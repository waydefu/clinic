import { describe, expect, it } from 'vitest';
import { transform } from 'esbuild';
import { gzipSync } from 'node:zlib';
import { readFile } from 'node:fs/promises';
import { planHashedBuild } from './build-web.mjs';
import {
  BUSINESS_TAB_ASSET_SOURCES,
  BUSINESS_TAB_GZIP_BUDGET_BYTES,
  CALENDAR_ON_DEMAND_ASSET_SOURCES,
  CALENDAR_ON_DEMAND_GZIP_BUDGET_BYTES,
  CALENDAR_SESSION_ASSET_SOURCES,
  CALENDAR_SESSION_GZIP_BUDGET_BYTES,
  CALENDAR_STEPS_ASSET_SOURCES,
  CALENDAR_STEPS_GZIP_BUDGET_BYTES,
  STAFF_STEP_UP_ASSET_SOURCES,
  STAFF_STEP_UP_GZIP_BUDGET_BYTES,
  moduleGraphDepth,
  planBudgetReport,
  planDeferredBusinessAssetReport,
  planDynamicImportReport,
  staticallyLoaded
} from './check-performance-budget.mjs';

// 傳輸大小在正式執行是 gzip；測試改用原始位元組長度，讓每個斷言都是可算的數字。
const rawSize = { transferSizeOf: (content) => Buffer.byteLength(content) };

function html({ modules = [], preloads = [], styles = [] } = {}) {
  return [
    '<!doctype html><html><head>',
    ...preloads.map((path) => `<link rel="modulepreload" href="/${path}" />`),
    ...styles.map((path) => `<link rel="stylesheet" href="/${path}" />`),
    '</head><body>',
    ...modules.map((path) => `<script type="module" src="/${path}"></script>`),
    '</body></html>'
  ].join('\n');
}

describe('module graph depth', () => {
  it('counts a module declared directly in the HTML as depth one', () => {
    const files = new Map([
      ['index.html', html({ modules: ['app.js'] })],
      ['app.js', 'export const a = 1;']
    ]);

    expect(moduleGraphDepth('index.html', files)).toMatchObject({
      maxDepth: 1,
      moduleCount: 1
    });
  });

  // 深度就是「瀏覽器要連續發現幾輪才拿得到全部模組」，每一輪都是一次往返。
  it('counts an import chain as increasing depth', () => {
    const files = new Map([
      ['index.html', html({ modules: ['a.js'] })],
      ['a.js', "import './b.js';"],
      ['b.js', "import './c.js';"],
      ['c.js', 'export const c = 1;']
    ]);

    expect(moduleGraphDepth('index.html', files).maxDepth).toBe(3);
  });

  it('treats a preloaded module as discovered in the first round', () => {
    const files = new Map([
      ['index.html', html({ modules: ['a.js'], preloads: ['b.js'] })],
      ['a.js', "import './b.js';"],
      ['b.js', 'export const b = 1;']
    ]);

    const graph = moduleGraphDepth('index.html', files);

    expect(graph.maxDepth).toBe(1);
    expect(graph.unpreloaded).toEqual([]);
  });

  it('names the modules that are imported but never preloaded', () => {
    const files = new Map([
      ['index.html', html({ modules: ['a.js'] })],
      ['a.js', "import './b.js';"],
      ['b.js', 'export const b = 1;']
    ]);

    expect(moduleGraphDepth('index.html', files).unpreloaded).toEqual(['b.js']);
  });

  it('ignores an import that does not resolve to a built file', () => {
    const files = new Map([
      ['index.html', html({ modules: ['a.js'] })],
      ['a.js', "import 'https://cdn.example.com/x.js';"]
    ]);

    expect(moduleGraphDepth('index.html', files).moduleCount).toBe(1);
  });
});

describe('budget report', () => {
  const budgets = [
    {
      path: '*',
      justification: '實測值加兩成餘裕',
      resourceSizes: [{ resourceType: 'script', budget: 1 }],
      resourceCounts: [{ resourceType: 'script', budget: 2 }]
    }
  ];

  // 沒有理由的數字，下一個人只會直接調大它。這條規則讓預算必須自我解釋。
  it('rejects a budget that does not say where its numbers came from', () => {
    const files = new Map([
      ['index.html', html({ modules: ['a.js'] })],
      ['a.js', 'x']
    ]);

    const report = planBudgetReport(
      files,
      [
        {
          path: '*',
          resourceSizes: [{ resourceType: 'script', budget: 1 }],
          resourceCounts: [{ resourceType: 'script', budget: 2 }]
        }
      ],
      rawSize
    );

    expect(report.violations.join('\n')).toContain('justification');
  });

  it('passes an entry point inside its budget', () => {
    const files = new Map([
      ['index.html', html({ modules: ['a.js'] })],
      ['a.js', 'x']
    ]);

    const report = planBudgetReport(files, budgets, rawSize);

    expect(report.violations ?? []).toEqual([]);
  });

  // 預算以 KiB 計；超過就必須擋，否則預算只是註解。
  it('reports an entry point that exceeds its size budget', () => {
    const files = new Map([
      ['index.html', html({ modules: ['big.js'] })],
      ['big.js', 'x'.repeat(4096)]
    ]);

    const report = planBudgetReport(files, budgets, rawSize);

    expect(JSON.stringify(report)).toContain('big.js'.slice(0, 3));
    expect(report.violations.length).toBeGreaterThan(0);
  });

  it('does not count apple-touch-icon as a page-load image', () => {
    const files = new Map([
      [
        'index.html',
        '<link rel="apple-touch-icon" href="/pwa/a.png" /><script type="module" src="/a.js"></script>'
      ],
      ['a.js', 'x'],
      ['pwa/a.png', Buffer.alloc(8192)]
    ]);

    const report = planBudgetReport(files, budgets, rawSize);

    expect(JSON.stringify(report)).not.toContain('a.png');
    expect(report.violations ?? []).toEqual([]);
  });

  it('reports a reference that resolves to no built file', () => {
    const files = new Map([['index.html', html({ modules: ['missing.js'] })]]);

    const report = planBudgetReport(files, budgets, rawSize);

    expect(JSON.stringify(report)).toContain('missing.js');
  });

  // 2026-08-02：官網 12 張素材裡有 9 張只被 JS 用字串常數指到，那些位元組先前
  // 對這道預算完全隱形——頁面下載 2.2 MB，gate 只看到 522 KiB 而且全綠。
  it('counts an image that only a script references by string', () => {
    const files = new Map([
      ['index.html', html({ modules: ['a.js'] })],
      ['a.js', "export const card = { image: '/clinic-assets/doctor.webp' };"],
      ['clinic-assets/doctor.webp', 'x'.repeat(4096)]
    ]);

    const report = planBudgetReport(
      files,
      [
        {
          path: '*',
          justification: '實測值加兩成餘裕',
          resourceSizes: [{ resourceType: 'image', budget: 1 }]
        }
      ],
      rawSize
    );

    expect(report.entries[0].counts.get('image')).toBe(1);
    expect(report.violations.join('\n')).toContain('image');
  });

  // 反面：OG 分享圖不是這一頁的子資源。訪客的瀏覽器從不請求它——抓它的是社群
  // 平台的爬蟲，抓完快取在平台那邊。把它算進 image 桶會逼人為了沒有訪客下載的
  // 位元組去調高一個面向訪客的預算，那個數字從此不代表任何事。
  //
  // 它的體積由 check-web-ui.mjs 依 og-booking.metadata.json 的 maxBytes 守。
  // 完整理由見 check-performance-budget.mjs 裡 HTML_REFERENCE 底下的排除說明。
  it('leaves a meta og:image out of the page transfer weight', () => {
    const files = new Map([
      [
        'index.html',
        `${html({ modules: ['a.js'] })}<meta property="og:image" content="/og-booking.jpg" />`
      ],
      ['a.js', 'export const a = 1;'],
      ['og-booking.jpg', 'x'.repeat(60000)]
    ]);

    const report = planBudgetReport(
      files,
      [
        {
          path: '*',
          justification: '實測值加兩成餘裕',
          resourceSizes: [{ resourceType: 'image', budget: 1 }]
        }
      ],
      rawSize
    );

    expect(report.entries[0].counts.get('image')).toBeUndefined();
    expect(report.entries[0].resources).not.toContain('og-booking.jpg');
    expect(report.violations).toEqual([]);
  });

  // 反面：導覽目標不是子資源。`/booking` 由 Hosting rewrite 對應到別的頁面，
  // 把它當成缺失的資源會讓 gate 為了一個根本不存在的檔案而紅燈。
  it('ignores an extension-less route string in a script', () => {
    const files = new Map([
      ['index.html', html({ modules: ['a.js'] })],
      ['a.js', "export const BOOKING_PATH = '/booking';"]
    ]);

    const report = planBudgetReport(files, budgets, rawSize);

    expect(report.violations ?? []).toEqual([]);
  });

  it('walks the transitive closure rather than only direct references', () => {
    const files = new Map([
      ['index.html', html({ modules: ['a.js'] })],
      ['a.js', "import './b.js';"],
      ['b.js', 'x'.repeat(4096)]
    ]);

    const report = planBudgetReport(files, budgets, rawSize);

    expect(report.violations.length).toBeGreaterThan(0);
  });

  // 比較「實際 > undefined」永遠是 false：沒有數字的上限等於沒有上限。
  it.each([undefined, null, Number.NaN, Infinity, -1, '50'])(
    'rejects a budget row whose budget is %s',
    (budget) => {
      const files = new Map([
        ['index.html', html({ modules: ['app.js'] })],
        ['app.js', 'export const a = 1;']
      ]);
      const violations = (page) =>
        planBudgetReport(
          files,
          [{ path: '*', justification: '合成', ...page }],
          rawSize
        ).violations;

      expect(
        violations({ resourceSizes: [{ resourceType: 'script', budget }] })
      ).toEqual([expect.stringContaining('resourceSizes 的 script')]);
      expect(
        violations({ resourceCounts: [{ resourceType: 'script', budget }] })
      ).toEqual([expect.stringContaining('resourceCounts 的 script')]);
      // 沒寫 maxDiscoveryDepth 是「這頁不量深度」，寫了就要是數字。
      if (budget !== undefined)
        expect(
          violations({ moduleGraph: { maxDiscoveryDepth: budget } })
        ).toEqual([expect.stringContaining('maxDiscoveryDepth')]);
    }
  );

  it('accepts a budget of zero', () => {
    expect(
      planBudgetReport(
        new Map([['index.html', html()]]),
        [
          {
            path: '*',
            justification: '合成',
            resourceSizes: [{ resourceType: 'font', budget: 0 }]
          }
        ],
        rawSize
      ).violations
    ).toEqual([]);
  });

  it('prefers an exact path budget over the wildcard budget', () => {
    const files = new Map([
      ['index.html', html({ modules: ['a.js'] })],
      ['a.js', 'x'.repeat(4096)]
    ]);

    const generous = planBudgetReport(
      files,
      [
        ...budgets,
        {
          path: '/index.html',
          justification: '這一頁刻意允許較大的載荷',
          resourceSizes: [{ resourceType: 'script', budget: 100 }],
          resourceCounts: [{ resourceType: 'script', budget: 100 }]
        }
      ],
      rawSize
    );

    expect(generous.violations ?? []).toEqual([]);
  });
});

function deferredBusinessFixture() {
  const manifest = Object.fromEntries(
    [...CALENDAR_SESSION_ASSET_SOURCES, ...BUSINESS_TAB_ASSET_SOURCES].map(
      (sourcePath) => {
        const dot = sourcePath.lastIndexOf('.');
        return [
          sourcePath,
          `built/${sourcePath.slice(0, dot)}.fixture${sourcePath.slice(dot)}`
        ];
      }
    )
  );
  const client = manifest['calendar-pilot-client.js'];
  const stylesheet = manifest['calendar-pilot.css'];
  const authority = manifest['modules/calendar-pilot-authority.js'];
  const reauth = manifest['modules/business-reauth.js'];
  const businessView = manifest['modules/business-view.js'];
  const files = new Map([
    ['index.html', html({ modules: ['app.js'] })],
    ['app.js', "import './shared.js';"],
    ['shared.js', 'export const shared = 1;'],
    [client, "import '../shared.js'; import './client-dependency.js';"],
    ['built/client-dependency.js', 'export const client = 1;'],
    [stylesheet, "body { background: url('./texture.svg'); }"],
    ['built/texture.svg', '<svg></svg>'],
    [authority, 'export const authority = 1;'],
    [
      reauth,
      "import('../calendar-pilot-client.fixture.js'); import('../../shared.js');"
    ],
    [businessView, "import '../../shared.js'; import './business-helper.js';"],
    ['built/modules/business-helper.js', 'export const helper = 1;']
  ]);
  return {
    files,
    manifest,
    config: {
      budgetBytes: BUSINESS_TAB_GZIP_BUDGET_BYTES,
      justification: 'Business tab ceiling.'
    },
    calendarConfig: {
      budgetBytes: CALENDAR_SESSION_GZIP_BUDGET_BYTES,
      justification: 'Calendar session ceiling.'
    },
    calendarOpts: {
      ...rawSize,
      sources: CALENDAR_SESSION_ASSET_SOURCES,
      capBytes: CALENDAR_SESSION_GZIP_BUDGET_BYTES,
      label: 'calendar session'
    },
    businessView,
    businessHelper: 'built/modules/business-helper.js'
  };
}

describe('deferred business asset budget', () => {
  it('accepts the inclusive 14 KiB business limit and excludes initial/shared/calendar resources', () => {
    const fixture = deferredBusinessFixture();
    const initial = planDeferredBusinessAssetReport(
      fixture.files,
      fixture.manifest,
      fixture.config,
      { ...rawSize, featurePresent: true }
    );
    const otherDeferredBytes =
      initial.bytes -
      Buffer.byteLength(fixture.files.get(fixture.businessHelper));
    fixture.files.set(
      fixture.businessHelper,
      'x'.repeat(fixture.config.budgetBytes - otherDeferredBytes)
    );

    const report = planDeferredBusinessAssetReport(
      fixture.files,
      fixture.manifest,
      fixture.config,
      rawSize
    );

    expect(report.bytes).toBe(15 * 1024);
    expect(report.violations).toEqual([]);
    expect(report.resources).not.toContain('shared.js');
    expect(report.resources).not.toContain('built/texture.svg');
    expect(
      report.resources.filter(
        (path) => path === 'built/modules/business-helper.js'
      )
    ).toHaveLength(1);
  });

  it('rejects a deferred aggregate one byte above its configured ceiling', () => {
    const fixture = deferredBusinessFixture();
    const initial = planDeferredBusinessAssetReport(
      fixture.files,
      fixture.manifest,
      fixture.config,
      rawSize
    );
    const otherDeferredBytes =
      initial.bytes -
      Buffer.byteLength(fixture.files.get(fixture.businessHelper));
    fixture.files.set(
      fixture.businessHelper,
      'x'.repeat(fixture.config.budgetBytes + 1 - otherDeferredBytes)
    );
    const report = planDeferredBusinessAssetReport(
      fixture.files,
      fixture.manifest,
      fixture.config,
      rawSize
    );

    expect(report.bytes).toBe(15 * 1024 + 1);
    expect(report.violations.join('\n')).toContain(
      'exceeding the 15360-byte ceiling'
    );
  });

  it('does not count calendar-bucket resources again in the business bucket', () => {
    const fixture = deferredBusinessFixture();
    const calendar = planDeferredBusinessAssetReport(
      fixture.files,
      fixture.manifest,
      fixture.calendarConfig,
      fixture.calendarOpts
    );
    const unexcluded = planDeferredBusinessAssetReport(
      fixture.files,
      fixture.manifest,
      fixture.config,
      rawSize
    );
    const business = planDeferredBusinessAssetReport(
      fixture.files,
      fixture.manifest,
      fixture.config,
      { ...rawSize, exclude: new Set(calendar.resources) }
    );

    // business-reauth dynamically imports the calendar client: reachable, but
    // owned by the calendar bucket.
    expect(unexcluded.resources).toContain(
      fixture.manifest['calendar-pilot-client.js']
    );
    expect(calendar.resources).toContain(
      fixture.manifest['calendar-pilot-client.js']
    );
    expect(calendar.resources).toContain('built/texture.svg');
    expect(business.resources).toEqual(
      expect.arrayContaining([fixture.businessView, fixture.businessHelper])
    );
    for (const path of calendar.resources)
      expect(business.resources).not.toContain(path);
  });

  it('flags each bucket independently when both exceed their ceilings', () => {
    const fixture = deferredBusinessFixture();
    fixture.files.set(fixture.businessHelper, 'x'.repeat(15 * 1024 + 1));
    fixture.files.set('built/client-dependency.js', 'x'.repeat(70 * 1024 + 1));
    const calendar = planDeferredBusinessAssetReport(
      fixture.files,
      fixture.manifest,
      fixture.calendarConfig,
      fixture.calendarOpts
    );
    const business = planDeferredBusinessAssetReport(
      fixture.files,
      fixture.manifest,
      fixture.config,
      { ...rawSize, exclude: new Set(calendar.resources) }
    );

    expect(calendar.violations.join('\n')).toContain(
      'Deferred calendar session transfer'
    );
    expect(calendar.violations.join('\n')).toContain('71680-byte ceiling');
    expect(business.violations.join('\n')).toContain(
      'Deferred business transfer'
    );
    expect(business.violations.join('\n')).toContain('15360-byte ceiling');
  });

  it('fails closed when the L3 feature exists but the build manifest is missing', () => {
    const fixture = deferredBusinessFixture();
    const report = planDeferredBusinessAssetReport(
      fixture.files,
      undefined,
      fixture.config,
      rawSize
    );

    expect(report.violations.join('\n')).toContain(
      'asset-manifest.json is missing'
    );
  });

  it('fails closed when a required root has no exact manifest mapping', () => {
    const fixture = deferredBusinessFixture();
    delete fixture.manifest['modules/business-view.js'];
    const report = planDeferredBusinessAssetReport(
      fixture.files,
      fixture.manifest,
      fixture.config,
      rawSize
    );

    expect(report.violations.join('\n')).toContain(
      'no safe exact mapping for modules/business-view.js'
    );
  });

  it('fails closed when the deferred budget config is missing', () => {
    const fixture = deferredBusinessFixture();
    const report = planDeferredBusinessAssetReport(
      fixture.files,
      fixture.manifest,
      undefined
    );

    expect(report.violations.join('\n')).toContain(
      'deferred-asset-budget.json is missing'
    );
  });

  it('fails closed when the feature is in the manifest but its budget config is missing', () => {
    const fixture = deferredBusinessFixture();
    const report = planDeferredBusinessAssetReport(
      fixture.files,
      fixture.manifest,
      undefined,
      rawSize
    );

    expect(report.violations.join('\n')).toContain(
      'deferred-asset-budget.json is missing'
    );
  });

  it('fails closed when a manifest-mapped root file is absent from dist', () => {
    const fixture = deferredBusinessFixture();
    fixture.manifest['calendar-pilot.css'] = 'built/missing.fixture.css';
    const report = planDeferredBusinessAssetReport(
      fixture.files,
      fixture.manifest,
      fixture.calendarConfig,
      fixture.calendarOpts
    );

    expect(report.violations.join('\n')).toContain(
      'mapped asset calendar-pilot.css'
    );
  });

  it('fails closed when a deferred dependency is missing from dist', () => {
    const fixture = deferredBusinessFixture();
    fixture.files.set(
      fixture.businessView,
      "import './missing-dependency.js';"
    );
    const report = planDeferredBusinessAssetReport(
      fixture.files,
      fixture.manifest,
      fixture.config,
      rawSize
    );

    expect(report.violations.join('\n')).toContain(
      'references a missing dist resource'
    );
  });

  it('includes minified quoted and nested CSS imports in the gzip budget', async () => {
    const fixture = deferredBusinessFixture();
    const rootCss = await transform('@import "./existing.abc123.css";', {
      loader: 'css',
      minify: true
    });
    const importedCss = await transform('@import "./nested.456def.css";', {
      loader: 'css',
      minify: true
    });
    let seed = 0x12345678;
    const largeCssSource = Array.from({ length: 22_000 }, (_, index) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const token = seed.toString(16).padStart(8, '0');
      return `.r${index.toString(36)}{--payload:"${token}"}`;
    }).join('');
    const largeCss = await transform(largeCssSource, {
      loader: 'css',
      minify: true
    });
    fixture.files.set(fixture.manifest['calendar-pilot.css'], rootCss.code);
    fixture.files.set('built/existing.abc123.css', importedCss.code);
    fixture.files.set('built/nested.456def.css', largeCss.code);
    const largeGzipBytes = gzipSync(largeCss.code).length;

    const report = planDeferredBusinessAssetReport(
      fixture.files,
      fixture.manifest,
      fixture.calendarConfig,
      {
        ...fixture.calendarOpts,
        transferSizeOf: (content) => gzipSync(content).length
      }
    );

    expect(rootCss.code).toContain('@import"./existing.abc123.css"');
    expect(largeGzipBytes).toBeGreaterThan(fixture.calendarConfig.budgetBytes);
    expect(report.resources).toContain('built/existing.abc123.css');
    expect(report.resources).toContain('built/nested.456def.css');
    expect(report.violations.join('\n')).toContain(
      'exceeding the 71680-byte ceiling'
    );
  });

  it('does not count the same CSS import twice when it also appears in url()', () => {
    const fixture = deferredBusinessFixture();
    fixture.files.set(
      fixture.manifest['calendar-pilot.css'],
      "@import url('./existing.abc123.css'); body { background: url('./existing.abc123.css'); }"
    );
    fixture.files.set(
      'built/existing.abc123.css',
      '.existing { display: block; }'
    );

    const report = planDeferredBusinessAssetReport(
      fixture.files,
      fixture.manifest,
      fixture.calendarConfig,
      fixture.calendarOpts
    );

    expect(
      report.resources.filter((path) => path === 'built/existing.abc123.css')
    ).toHaveLength(1);
  });

  it('does not parse a different at-keyword with an import prefix', () => {
    const fixture = deferredBusinessFixture();
    fixture.files.set(
      fixture.manifest['calendar-pilot.css'],
      '@important.css { color: red; }'
    );

    const report = planDeferredBusinessAssetReport(
      fixture.files,
      fixture.manifest,
      fixture.calendarConfig,
      fixture.calendarOpts
    );

    expect(report.violations).toEqual([]);
    expect(report.resources).not.toContain('built/ant.css');
  });

  it('fails closed when a minified CSS import target is missing from dist', async () => {
    const fixture = deferredBusinessFixture();
    const minifiedCss = await transform('@import "./missing.abc123.css";', {
      loader: 'css',
      minify: true
    });
    fixture.files.set(fixture.manifest['calendar-pilot.css'], minifiedCss.code);

    const report = planDeferredBusinessAssetReport(
      fixture.files,
      fixture.manifest,
      fixture.calendarConfig,
      fixture.calendarOpts
    );

    expect(report.violations.join('\n')).toContain('missing.abc123.css');
  });

  it('includes dynamic imports in the deferred resource closure', () => {
    const fixture = deferredBusinessFixture();
    fixture.files.set(
      fixture.manifest['modules/business-reauth.js'],
      "import('./missing-lazy-dependency.js'); import('../../shared.js');"
    );
    const report = planDeferredBusinessAssetReport(
      fixture.files,
      fixture.manifest,
      fixture.config,
      rawSize
    );

    expect(report.violations.join('\n')).toContain(
      'missing-lazy-dependency.js'
    );
  });

  it('fails closed for comment-separated static, from, and dynamic imports', () => {
    const fixture = deferredBusinessFixture();
    fixture.files.set(
      fixture.businessView,
      "import /* side effect */ './missing-static.js'; import { value } /* imported names */ from /* target */ './missing-from.js'; import /* dynamic */ ('./missing-dynamic.js');"
    );

    const report = planDeferredBusinessAssetReport(
      fixture.files,
      fixture.manifest,
      fixture.config,
      rawSize
    );
    const violations = report.violations.join('\n');

    expect(violations).toContain('missing-static.js');
    expect(violations).toContain('missing-from.js');
    expect(violations).toContain('missing-dynamic.js');
  });

  it('fails closed when the deferred budget config is incomplete or relaxes 14 KiB', () => {
    const fixture = deferredBusinessFixture();
    const incomplete = planDeferredBusinessAssetReport(
      fixture.files,
      fixture.manifest,
      { budgetBytes: fixture.config.budgetBytes },
      rawSize
    );
    const relaxed = planDeferredBusinessAssetReport(
      fixture.files,
      fixture.manifest,
      {
        ...fixture.config,
        budgetBytes: fixture.config.budgetBytes + 1
      },
      rawSize
    );

    expect(incomplete.violations.join('\n')).toContain('justification');
    expect(relaxed.violations.join('\n')).toContain('no greater than 15360');
  });

  it('has no deferred group on a branch without the business-view feature', () => {
    const report = planDeferredBusinessAssetReport(
      new Map([['index.html', '<section id="case-section"></section>']]),
      undefined,
      undefined,
      { featurePresent: false, ...rawSize }
    );

    expect(report).toMatchObject({ active: false, bytes: 0, violations: [] });
  });

  it('activates the gate for an unquoted business section id', () => {
    const files = new Map([
      ['index.html', '<section id=business-section></section>']
    ]);
    const report = planDeferredBusinessAssetReport(files, undefined, undefined);

    expect(report.active).toBe(true);
    expect(report.violations.join('\n')).toContain(
      'asset-manifest.json is missing'
    );
    expect(report.violations.join('\n')).toContain(
      'deferred-asset-budget.json is missing'
    );
  });

  it('builds the minified CSS import regression through planHashedBuild', async () => {
    const rootCss = await transform('@import "./extra.css";', {
      loader: 'css',
      minify: true
    });
    const extraCss = await transform('.extra { display: block; }', {
      loader: 'css',
      minify: true
    });
    const inputFiles = new Map([
      ['index.html', html({ modules: ['app.js'] })],
      ['app.js', 'export const appReady = true;'],
      ['calendar-pilot-client.js', 'export const clientReady = true;'],
      ['calendar-pilot.css', rootCss.code],
      ['extra.css', extraCss.code],
      [
        'modules/calendar-pilot-authority.js',
        'export const authorityReady = true;'
      ],
      ['modules/business-reauth.js', 'export const reauthReady = true;'],
      ['modules/business-view.js', 'export const viewReady = true;']
    ]);
    const { outputs, manifest } = planHashedBuild(inputFiles);
    const rootOutput = manifest.get('calendar-pilot.css');
    const extraOutput = manifest.get('extra.css');
    const report = planDeferredBusinessAssetReport(
      outputs,
      Object.fromEntries(manifest),
      {
        budgetBytes: CALENDAR_SESSION_GZIP_BUDGET_BYTES,
        justification: 'Calendar session ceiling.'
      },
      {
        ...rawSize,
        sources: CALENDAR_SESSION_ASSET_SOURCES,
        capBytes: CALENDAR_SESSION_GZIP_BUDGET_BYTES
      }
    );

    expect(String(outputs.get(rootOutput))).toContain(
      `@import"./${extraOutput}"`
    );
    expect(extraOutput).toMatch(/extra\.[a-f0-9]{10}\.css$/);
    expect(outputs.has(extraOutput)).toBe(true);
    expect(outputs.has('extra.css')).toBe(false);
    expect(report.resources).toContain(extraOutput);
    expect(report.bytes).toBeGreaterThan(0);
    expect(report.violations).toEqual([]);
  });
});

describe('CSS URL identity in the resource closure', () => {
  const roomy = [
    {
      path: '*',
      justification: 'Synthetic closure regression.',
      resourceSizes: [{ resourceType: 'total', budget: 100 }]
    }
  ];
  it.each([
    '@import "./leaf.css?version=1#part";',
    '@import url("./leaf.css?version=1#part");',
    '@import "/leaf.css?version=1#part";'
  ])('counts the emitted stylesheet behind %s', (css) => {
    const files = new Map([
      ['index.html', html({ styles: ['root.css'] })],
      ['root.css', css],
      ['leaf.css', '.leaf{color:green}']
    ]);
    const report = planBudgetReport(files, roomy, rawSize);
    expect(report.violations).toEqual([]);
    expect(report.entries[0].resources).toEqual(
      expect.arrayContaining(['root.css', 'leaf.css'])
    );
    expect(report.entries[0].counts.get('stylesheet')).toBe(2);
    const denied = planBudgetReport(
      files,
      [
        {
          path: '*',
          justification: 'Negative regression.',
          resourceSizes: [{ resourceType: 'stylesheet', budget: 0 }]
        }
      ],
      rawSize
    );
    expect(denied.violations.length).toBeGreaterThan(0);
  });
  it('resolves encoded image names and strips only lookup query/fragment', () => {
    const css = '.x{background:url("./image%20name.svg?v=1#part")}';
    const files = new Map([
      ['index.html', html({ styles: ['root.css'] })],
      ['root.css', css],
      ['image name.svg', '<svg/>']
    ]);
    const report = planBudgetReport(files, roomy, rawSize);
    expect(report.violations).toEqual([]);
    expect(report.entries[0].resources).toContain('image name.svg');
    expect(files.get('root.css')).toBe(css);
  });
  it('still rejects a missing local resource with a suffix', () => {
    const files = new Map([
      ['index.html', html({ styles: ['root.css'] })],
      ['root.css', '@import "./missing.css?v#part";']
    ]);
    const report = planBudgetReport(files, roomy, rawSize);
    expect(report.violations.join('\n')).toContain('missing.css');
  });
  it('does not count comments, unrelated strings, external, data or fragment references', () => {
    const css =
      '/* url(missing.png) @import "missing.css"; */ .x{content:"url(missing.png)";filter:url(#local);background:url(data:image/svg+xml,opaque)} @import "https://example.invalid/x.css"; @import url(//example.invalid/y.css);';
    const files = new Map([
      ['index.html', html({ styles: ['root.css'] })],
      ['root.css', css]
    ]);
    const report = planBudgetReport(files, roomy, rawSize);
    expect(report.violations).toEqual([]);
    expect(report.entries[0].counts.get('stylesheet')).toBe(1);
  });
});

describe('calendar on-demand tools budget', () => {
  const onDemandRoot = 'modules/calendar-pilot-tools.js';
  function fixture() {
    const files = new Map([
      ['index.html', html()],
      ['c.js', "import('./modules/t.js');"],
      ['modules/t.js', "import './dep.js'; export const t = 1;"],
      ['modules/dep.js', 'export const dep = 1;']
    ]);
    const manifest = {
      'calendar-pilot-client.js': 'c.js',
      [onDemandRoot]: 'modules/t.js'
    };
    return { files, manifest };
  }
  const config = { budgetBytes: 100, justification: 'Tools.' };
  const options = {
    ...rawSize,
    featurePresent: true,
    sources: CALENDAR_ON_DEMAND_ASSET_SOURCES,
    capBytes: CALENDAR_ON_DEMAND_GZIP_BUDGET_BYTES,
    label: 'calendar on-demand tools'
  };

  it('measures the lazily loaded file and what only it imports', () => {
    const { files, manifest } = fixture();
    const report = planDeferredBusinessAssetReport(
      files,
      manifest,
      config,
      options
    );
    expect(report.resources).toEqual(['modules/dep.js', 'modules/t.js']);
    expect(report.violations).toEqual([]);
  });

  it('leaves a module the session also loads at start to the session bucket', () => {
    const { files, manifest } = fixture();
    files.set('c.js', "import './modules/dep.js'; import('./modules/t.js');");
    const atStart = staticallyLoaded(files, manifest, [
      'calendar-pilot-client.js',
      'not-in-the-manifest.js'
    ]);
    expect([...atStart].sort()).toEqual(['c.js', 'modules/dep.js']);
    expect(
      planDeferredBusinessAssetReport(files, manifest, config, {
        ...options,
        exclude: atStart
      }).resources
    ).toEqual(['modules/t.js']);
  });

  it('fails when its bucket is removed or exceeded', () => {
    const { files, manifest } = fixture();
    expect(
      planDeferredBusinessAssetReport(
        files,
        manifest,
        undefined,
        options
      ).violations.join('\n')
    ).toContain('calendar on-demand tools budget');
    expect(
      planDeferredBusinessAssetReport(
        files,
        manifest,
        { ...config, budgetBytes: 10 },
        options
      ).violations.join('\n')
    ).toContain('exceeding the 10-byte ceiling');
  });
});

// PERF-CALENDAR-STEPS-2026-12-26
describe('calendar steps budget', () => {
  // The step sheet is a module plus its stylesheet; the calendar client reaches
  // the module by import(), so the session bucket must leave both out.
  const files = new Map([
    ['index.html', html({ modules: ['a.js'] })],
    ['a.js', 'export const a = 1;'],
    ['client.js', "import('./modules/steps.js'); export const c = 1;"],
    ['modules/steps.js', "import './shared.js'; export const s = 1;"],
    ['modules/shared.js', 'export const t = 1;'],
    ['steps.css', '.cp-steps { margin: 0; }']
  ]);
  const manifest = {
    'calendar-pilot-client.js': 'client.js',
    'modules/calendar-steps.js': 'modules/steps.js',
    'calendar-steps.css': 'steps.css'
  };
  const report = (config, options = {}) =>
    planDeferredBusinessAssetReport(files, manifest, config, {
      ...rawSize,
      featurePresent: true,
      sources: CALENDAR_STEPS_ASSET_SOURCES,
      capBytes: CALENDAR_STEPS_GZIP_BUDGET_BYTES,
      label: 'calendar steps',
      ...options
    });

  it('measures the module with its stylesheet, and the calendar session does not count them again', () => {
    const steps = report({ budgetBytes: 500, justification: 'Steps.' });
    expect(steps.resources).toEqual([
      'modules/shared.js',
      'modules/steps.js',
      'steps.css'
    ]);
    expect(steps.violations).toEqual([]);
    const session = report(
      { budgetBytes: 500, justification: 'Session.' },
      {
        sources: ['calendar-pilot-client.js'],
        exclude: new Set(steps.resources)
      }
    );
    expect(session.resources).toEqual(['client.js']);
  });

  it('fails when its bucket is removed, exceeded or relaxed past 9.5 KiB', () => {
    const violations = (config) => report(config).violations.join('\n');
    expect(violations(undefined)).toContain('calendar steps budget');
    expect(violations({ budgetBytes: 10, justification: 'Steps.' })).toContain(
      'exceeding the 10-byte ceiling'
    );
    expect(CALENDAR_STEPS_GZIP_BUDGET_BYTES).toBe(9.5 * 1024);
    expect(
      violations({
        budgetBytes: CALENDAR_STEPS_GZIP_BUDGET_BYTES + 1,
        justification: 'Steps.'
      })
    ).not.toBe('');
  });
});

describe('staff step-up budget', () => {
  // The workbench hands the module to the business tab, so the business
  // bucket never reaches it; this bucket is the only one that measures it.
  function fixture() {
    const files = new Map([
      ['index.html', html({ modules: ['a.js'] })],
      ['a.js', "import('./modules/b.js'); import('./modules/s.js');"],
      ['modules/b.js', "import './time.js'; export const b = 1;"],
      ['modules/s.js', "import './time.js'; export const s = 1;"],
      ['modules/time.js', 'export const t = 1;']
    ]);
    const manifest = {
      'modules/business-view.js': 'modules/b.js',
      'modules/staff-step-up.js': 'modules/s.js'
    };
    return { files, manifest };
  }
  const options = {
    ...rawSize,
    featurePresent: true,
    sources: STAFF_STEP_UP_ASSET_SOURCES,
    capBytes: STAFF_STEP_UP_GZIP_BUDGET_BYTES,
    label: 'staff step-up'
  };

  it('measures the step-up module and leaves what the business tab loads to that bucket', () => {
    const { files, manifest } = fixture();
    const business = planDeferredBusinessAssetReport(
      files,
      manifest,
      { budgetBytes: 100, justification: 'Business.' },
      {
        ...rawSize,
        featurePresent: true,
        sources: ['modules/business-view.js']
      }
    );
    expect(business.resources).toEqual(['modules/b.js', 'modules/time.js']);
    const report = planDeferredBusinessAssetReport(
      files,
      manifest,
      { budgetBytes: 100, justification: 'Step-up.' },
      { ...options, exclude: new Set(business.resources) }
    );
    expect(report.resources).toEqual(['modules/s.js']);
    expect(report.violations).toEqual([]);
  });

  it('fails when its bucket is removed, exceeded or relaxed past 8 KiB', () => {
    const { files, manifest } = fixture();
    const violations = (config) =>
      planDeferredBusinessAssetReport(
        files,
        manifest,
        config,
        options
      ).violations.join('\n');
    expect(violations(undefined)).toContain('staff step-up budget');
    expect(
      violations({ budgetBytes: 10, justification: 'Step-up.' })
    ).toContain('exceeding the 10-byte ceiling');
    expect(
      violations({ budgetBytes: 8 * 1024 + 1, justification: 'Step-up.' })
    ).toContain('no greater than 8192');
  });
});

describe('dynamic import registration', () => {
  const page = (script = "import('./modules/lazy.111.js');") =>
    new Map([
      ['index.html', html({ modules: ['app.111.js'] })],
      ['app.111.js', script],
      ['modules/lazy.111.js', "import('./nested.111.js');"],
      ['modules/nested.111.js', 'export const n = 1;'],
      ['modules/shared.111.js', 'export const s = 1;']
    ]);
  const manifest = {
    'index.html': 'index.html',
    'app.js': 'app.111.js',
    'modules/lazy.js': 'modules/lazy.111.js',
    'modules/nested.js': 'modules/nested.111.js',
    'modules/shared.js': 'modules/shared.111.js'
  };
  const check = (options, files = page()) =>
    planDynamicImportReport(files, manifest, options).violations;

  it('reports a target no budget sees, also one behind another dynamic import', () => {
    const violations = check({ exemptions: {} });
    expect(violations).toHaveLength(2);
    expect(violations[0]).toContain('modules/lazy.js');
    expect(violations[0]).toContain('app.js');
    expect(violations[1]).toContain('modules/nested.js');
    // 別組的人第一次看到就要知道去哪裡登記、寫什麼。
    expect(violations[0]).toContain('apps/web/deferred-asset-budget.json');
    expect(violations[0]).toContain('unbudgetedDynamicImports');
  });

  it('accepts a target that has a budget bucket or a reasoned exemption', () => {
    expect(
      check({
        budgeted: new Set(['modules/nested.111.js']),
        exemptions: { 'modules/lazy.js': '合成理由' }
      })
    ).toEqual([]);
  });

  it('accepts a target the page already loads at start', () => {
    expect(
      check(
        { exemptions: {} },
        page(
          "import './modules/shared.111.js'; import('./modules/shared.111.js');"
        )
      )
    ).toEqual([]);
  });

  it('still reports a target that only another page loads at start', () => {
    const files = page("import('./modules/shared.111.js');");
    files.set('other.html', html({ modules: ['modules/shared.111.js'] }));
    expect(check({ exemptions: {} }, files)).toEqual([
      expect.stringContaining('modules/shared.js')
    ]);
  });

  it.each(['', '   ', null, 1])(
    'rejects an exemption with reason %j',
    (reason) => {
      expect(
        check({
          budgeted: new Set(['modules/nested.111.js']),
          exemptions: { 'modules/lazy.js': reason }
        })
      ).toEqual([expect.stringMatching(/modules\/lazy\.js.*理由/)]);
    }
  );

  it('rejects an exemption that no longer matches an unbudgeted target', () => {
    const exemptions = {
      'modules/lazy.js': '合成理由',
      'modules/nested.js': '合成理由',
      'modules/gone.js': '合成理由'
    };
    expect(check({ exemptions })).toEqual([
      expect.stringMatching(/modules\/gone\.js.*刪掉/)
    ]);
    expect(
      check({ budgeted: new Set(['modules/nested.111.js']), exemptions })
    ).toHaveLength(2);
  });

  it('fails closed without an exemption list or on an unreadable import()', () => {
    expect(check({ exemptions: undefined })[0]).toContain(
      'unbudgetedDynamicImports'
    );
    expect(
      check({ exemptions: {} }, page('import(target); import.meta.url;'))
    ).toEqual([expect.stringMatching(/app\.js.*看不出/)]);
  });
});

describe('e2e copy of the deferred ceilings', () => {
  // business-tab.spec.ts cannot import this script (Playwright loads specs as
  // CommonJS and the script uses import.meta), so it keeps literal copies.
  it('matches the calendar session and business tab ceilings', async () => {
    const spec = await readFile(
      new URL('../tests/e2e/business-tab.spec.ts', import.meta.url),
      'utf8'
    );
    const ceiling = (name) => {
      const match = spec.match(new RegExp(`const ${name} = (\\d+) \\* 1024;`));
      expect(match, name).not.toBeNull();
      return Number(match[1]) * 1024;
    };

    expect(ceiling('CALENDAR_SESSION_GZIP_CEILING_BYTES')).toBe(
      CALENDAR_SESSION_GZIP_BUDGET_BYTES
    );
    expect(ceiling('BUSINESS_TAB_GZIP_CEILING_BYTES')).toBe(
      BUSINESS_TAB_GZIP_BUDGET_BYTES
    );
  });
});
