import { gzipSync } from 'node:zlib';
import { access, readFile, readdir } from 'node:fs/promises';
import { dirname, join, posix, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';

import { isDirectRun } from './direct-run.mjs';
import {
  cssAssetReferences,
  resolveCssReference
} from './web-build-planner.mjs';

// 效能預算 gate：對 `apps/web/dist`（實際會部署的內容雜湊產物）計算每個 HTML
// 進入點與延後商務分頁資源的「傳輸重量」，超過各自預算就讓建置失敗。
//
// 為什麼是靜態計算而不是在 CI 跑 Lighthouse：頁面重量的迴歸是**確定性**的
// ——同樣的產物永遠得到同樣的位元組數，所以它適合當 gate。實驗室量到的時間
// （LCP/CLS）在共用 runner 上會抖動，把它當硬性 gate 只會製造假紅燈；那部分
// 改在 Playwright 專案裡量（`tests/e2e/performance.spec.ts`），用同一份預算檔的
// `timings` 區段，門檻取 Core Web Vitals 的「良好」界線而非緊貼現值。
//
// 預算檔沿用 **Lighthouse budget.json 的格式**（`path`／`resourceSizes`／
// `resourceCounts`／`timings`，大小單位 KiB），所以之後真的接上 Lighthouse CI
// 時這份檔案可以直接餵進去，不必重寫。
//
// 大小一律以 **gzip 後**的位元組計算：Hosting 對文字資產會壓縮，使用者實際下載
// 的是壓縮後的量，拿未壓縮位元組定預算會把 CSS/JS 的預算訂得毫無意義。

const RESOURCE_TYPE_BY_EXTENSION = new Map([
  ['.js', 'script'],
  ['.mjs', 'script'],
  ['.css', 'stylesheet'],
  ['.png', 'image'],
  ['.jpg', 'image'],
  ['.jpeg', 'image'],
  ['.gif', 'image'],
  ['.webp', 'image'],
  ['.avif', 'image'],
  ['.svg', 'image'],
  ['.ico', 'image'],
  ['.woff', 'font'],
  ['.woff2', 'font'],
  ['.ttf', 'font'],
  ['.otf', 'font'],
  ['.html', 'document']
]);

const KIB = 1024;
// Ceilings live here; the json may only tighten them (two-key design).
// The calendar client loads at workbench boot in server mode; only the business
// tab chunks are truly deferred until the tab is selected.
export const CALENDAR_SESSION_GZIP_BUDGET_BYTES = 70 * KIB;
export const BUSINESS_TAB_GZIP_BUDGET_BYTES = 15 * KIB;
// 維護者頁與修正格式抽屜：第一次用到才載入，不算進日曆 session。
export const CALENDAR_ON_DEMAND_GZIP_BUDGET_BYTES = 12 * KIB;
// 審核頁最上面的通知區（沒送到的、要看一下的）：有東西要列才載入。
export const CALENDAR_NOTICES_GZIP_BUDGET_BYTES = 3 * KIB;
// 審核頁「這個事件要看一下」的步驟單與它的樣式：按了那張卡的一列才載入。
export const CALENDAR_STEPS_GZIP_BUDGET_BYTES = 9.5 * KIB;
// 登入頁的標誌與展開動畫：看得到登入頁、或剛登入才載入。
export const SIGN_IN_GZIP_BUDGET_BYTES = 12 * KIB;
// 員工驗證碼（對話框與設定區塊）：伺服器是新模式、或負責人給的設定連結才載入。
export const STAFF_STEP_UP_GZIP_BUDGET_BYTES = 8 * KIB;

// Resolve these exact public-source roots through build-web's source → hashed
// output manifest. The gate must not infer the current output hash from a name.
export const CALENDAR_SESSION_ASSET_SOURCES = Object.freeze([
  'calendar-pilot-client.js',
  'calendar-pilot.css',
  'modules/calendar-pilot-authority.js'
]);
export const CALENDAR_ON_DEMAND_ASSET_SOURCES = Object.freeze([
  'modules/calendar-pilot-tools.js'
]);
export const CALENDAR_NOTICES_ASSET_SOURCES = Object.freeze([
  'modules/calendar-notices.js'
]);
export const CALENDAR_STEPS_ASSET_SOURCES = Object.freeze([
  'modules/calendar-steps.js',
  'calendar-steps.css'
]);
export const SIGN_IN_ASSET_SOURCES = Object.freeze([
  'modules/signin-motion.js'
]);
export const STAFF_STEP_UP_ASSET_SOURCES = Object.freeze([
  'modules/staff-step-up.js'
]);
export const BUSINESS_TAB_ASSET_SOURCES = Object.freeze([
  'modules/business-reauth.js',
  'modules/business-view.js'
]);
const DEFERRED_BUSINESS_FEATURE_SOURCE = 'modules/business-view.js';
const BUSINESS_SECTION_MARKER =
  /<section\b(?=[^>]*\bid\s*=\s*(?:(["'])business-section\1|business-section(?=[\s/>])))[^>]*>/i;

function extensionOf(path) {
  const dot = path.lastIndexOf('.');
  return dot === -1 ? '' : path.slice(dot).toLowerCase();
}

function resourceTypeOf(path) {
  return RESOURCE_TYPE_BY_EXTENSION.get(extensionOf(path)) ?? 'other';
}

// Initial page traversal follows static module edges. Dynamic imports remain
// outside the initial budget and are followed when measuring a deferred group.
const JS_GAP = String.raw`(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*(?:\r?\n|$))*`;
const IMPORT_SPECIFIER = new RegExp(
  `(?:\\bfrom${JS_GAP}|\\bimport${JS_GAP})(['"])(\\.[^'"]+\\.js)\\1`,
  'g'
);
const DYNAMIC_IMPORT_SPECIFIER = new RegExp(
  `\\bimport${JS_GAP}\\(${JS_GAP}(['"])(\\.[^'"]+\\.js)\\1${JS_GAP}\\)`,
  'g'
);
// 任何 import()，包含上面讀不出目標的寫法（變數、樣板字串、root-absolute 路徑）。
const ANY_DYNAMIC_IMPORT = new RegExp(`(?<![.\\w$])import${JS_GAP}\\(`, 'g');
// HTML 只用 root-absolute 參照子資源（build 會把它們改寫成雜湊檔名）。
const HTML_REFERENCE = /\b(?:src|href)="(\/[^"#?]+)"/g;
// `<meta property="og:image">` 刻意不在 HTML_REFERENCE 裡——`content=` 不是
// `src`／`href`，所以 OG 圖永遠不會進入任何一頁的傳遞閉包。
//
// 這是**刻意的排除**，不是 `docs/reviews/2026-08-02-clinic-motion-and-assets.md`
// 第 4 節那種盲點的另一個實例。兩者看起來很像——都是「一個出貨的檔案，沒有任何
// 預算看得見它」——但差別在**誰下載它**。
//
// 這份預算量的是「訪客載入一頁時的傳輸重量」：document／script／stylesheet／
// image／font 全都是瀏覽器為了把這一頁畫出來而抓的東西。OG 圖不在那條路徑上，
// 它由 Facebook／LINE／X 的爬蟲在頁面之外抓，抓完快取在平台那邊，訪客的瀏覽器
// 永遠不會請求它。第 4 節那 9 張圖則是每個訪客都真的下載——位元組不會因為參照
// 方式不同就消失，那才是必須補進來的理由。
//
// 把它算進 `image` 會怎樣：`/patient.html` 的影像預算是 6 KiB，OG 圖一進來就爆，
// 而唯一的解法是把一個**面向訪客**的數字調高到足以容納沒有訪客會下載的位元組，
// 那個數字從此不代表任何事。第 4 節的毛病是綠燈沒有意義；這樣做是紅燈沒有意義，
// 而紅燈沒有意義的下場是有人把預算調鬆，真正的迴歸跟著被蓋掉。
//
// 那為什麼不另開一個 resourceType（例如 `social-image`）？因為這份預算檔**刻意
// 沿用 Lighthouse budget.json 的格式**（見檔首），而 Lighthouse 的 resourceType
// 是封閉列舉；自創型別會讓這份檔案不再能餵進 Lighthouse CI。為了一個檔案放棄整份
// 檔案的相容性，代價不對。何況這道預算的形狀是「從一個 HTML 進入點走傳遞閉包」，
// 而 OG 圖是整個站台的社群識別，不屬於任何一頁的載入——就算給它專屬的桶子，掛在
// entry point 底下仍然是歸錯類。
//
// 所以體積由 `check-web-ui.mjs` 守：那裡本來就管著這個檔案的合約（JPEG 簽章、
// 1200×630、SHA-256 對上 `og-booking.metadata.json`），2026-08-02 再加一條位元組
// 上限。迴歸照樣擋得住，只是擋在說得通的那道閘門——它當時是 806 KiB，全專案最大
// 的出貨檔，而那正是沒有任何閘門看著它的結果。
//
// 順帶一提，不追這條參照不會讓打錯的路徑溜過去：`check-web-ui.mjs` 逐字比對
// `<meta property="og:image" content="/og-booking.jpg" />` 並且真的去讀那個檔。
// 指令碼也會用字串常數指到圖片（`image: '/clinic-assets/doctor-yan.webp'`），而
// 那不是匯入，走不到上面的傳遞閉包。
//
// 2026-08-02：官網 12 張素材裡有 9 張只被 JS 這樣參照，於是 1.7 MB 的下載量對這
// 道預算完全隱形——`/clinic.html` 實際讓訪客下載 2.2 MB，gate 卻只看到 HTML 與
// CSS 摸得到的 522 KiB，而且全綠。位元組沒有因為參照方式不同就變少。
//
// 只認**帶影像副檔名**的 root-absolute 路徑：`/booking`、`/clinic/doctors` 這種
// 導覽字串沒有副檔名，不會被誤當成資源。
const SCRIPT_ASSET_REFERENCE =
  /(['"])(\/[^'"\s]+\.(?:png|jpe?g|gif|webp|avif|svg|ico))\1/g;

function referencesOf(path, content, { includeDynamicImports = false } = {}) {
  const source = String(content);
  const found = new Set();
  const extension = extensionOf(path);

  if (extension === '.html') {
    // apple-touch-icon 只在「加到主畫面」時由 iOS 抓，不在載入頁面的路徑上，
    // 與 OG 圖同理（見上）；不排除的話主畫面捷徑會吃掉 image 預算。
    const renderSource = source.replace(
      /<link\b[^>]*\brel="apple-touch-icon"[^>]*>/gi,
      ''
    );
    for (const match of renderSource.matchAll(HTML_REFERENCE)) {
      const target = match[1].slice(1);
      // 導覽不是子資源。兩種形式都要排除：指向另一個頁面（document），以及
      // 沒有副檔名而認不出型別的對外網址（other）。
      //
      // 先前只排除前者，於是 `/booking` 這種**沒有副檔名**的網址被當成缺失的
      // 資源而讓 gate 紅燈——它其實是導覽目標，由 Hosting 的 rewrite 對應到
      // patient.html。改成型別判斷之後，指向不存在的 .js／.css／圖片仍然會被
      // 抓出來，那才是這個檢查真正要守的東西。
      const type = resourceTypeOf(target);
      if (type === 'document' || type === 'other') continue;
      found.add(target);
    }
  } else if (extension === '.js') {
    for (const match of source.matchAll(IMPORT_SPECIFIER)) {
      found.add(posix.normalize(posix.join(posix.dirname(path), match[2])));
    }
    if (includeDynamicImports) {
      for (const match of source.matchAll(DYNAMIC_IMPORT_SPECIFIER)) {
        found.add(posix.normalize(posix.join(posix.dirname(path), match[2])));
      }
    }
    for (const match of source.matchAll(SCRIPT_ASSET_REFERENCE)) {
      found.add(match[2].slice(1));
    }
  } else if (extension === '.css') {
    for (const ref of cssAssetReferences(source)) {
      const reference = resolveCssReference(path, ref.value);
      if (reference !== undefined) found.add(reference.path);
    }
  }

  return [...found];
}

function resourceClosure(
  rootPath,
  files,
  { includeDynamicImports = false } = {}
) {
  const reached = new Set([rootPath]);
  const missing = [];
  const queue = [rootPath];
  while (queue.length > 0) {
    const path = queue.shift();
    for (const target of referencesOf(path, files.get(path), {
      includeDynamicImports
    })) {
      if (reached.has(target)) continue;
      if (!files.has(target)) {
        missing.push(`${path} → /${target}`);
        continue;
      }
      reached.add(target);
      queue.push(target);
    }
  }
  return { reached, missing };
}

function isPlainRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSafeBuiltAssetPath(path) {
  return (
    typeof path === 'string' &&
    path.length > 0 &&
    !posix.isAbsolute(path) &&
    posix.normalize(path) === path &&
    !path
      .split('/')
      .some((part) => part === '' || part === '.' || part === '..')
  );
}

/** 這些來源一載入就跟著載入的檔案：不跟 `import()`，對不到的來源由報告本身報錯。 */
export function staticallyLoaded(files, assetManifest, sources) {
  const reached = new Set();
  for (const source of sources) {
    const builtPath = isPlainRecord(assetManifest)
      ? assetManifest[source]
      : undefined;
    if (!isSafeBuiltAssetPath(builtPath) || !files.has(builtPath)) continue;
    for (const path of resourceClosure(builtPath, files).reached)
      reached.add(path);
  }
  return reached;
}

/**
 * Enforces the deferred employee business-tab transfer ceiling using exact
 * build-manifest entries and the same transitive resource parser as page budgets.
 * `featurePresent` lets the CLI fail closed when the source feature exists but
 * its generated manifest is missing. Old branches with no business-view source
 * legitimately have no deferred group.
 */
export function planDeferredBusinessAssetReport(
  files,
  assetManifest,
  budgetConfig,
  {
    featurePresent = budgetConfig !== undefined ||
      (isPlainRecord(assetManifest) &&
        Object.hasOwn(assetManifest, DEFERRED_BUSINESS_FEATURE_SOURCE)) ||
      BUSINESS_SECTION_MARKER.test(String(files.get('index.html') ?? '')),
    transferSizeOf = (content) => Buffer.byteLength(content),
    sources = BUSINESS_TAB_ASSET_SOURCES,
    capBytes = BUSINESS_TAB_GZIP_BUDGET_BYTES,
    exclude = new Set(),
    label = 'business'
  } = {}
) {
  if (!featurePresent)
    return {
      active: false,
      resources: [],
      bytes: 0,
      budgetBytes: undefined,
      violations: []
    };

  const violations = [];
  if (!isPlainRecord(assetManifest)) {
    violations.push(
      `Deferred ${label} budget: apps/web/asset-manifest.json is missing or invalid.`
    );
  }
  if (!isPlainRecord(budgetConfig)) {
    violations.push(
      `Deferred ${label} budget: apps/web/deferred-asset-budget.json is missing or invalid.`
    );
  }

  let budgetBytes;
  if (isPlainRecord(budgetConfig)) {
    budgetBytes = budgetConfig.budgetBytes;
    if (
      !Number.isSafeInteger(budgetBytes) ||
      budgetBytes <= 0 ||
      budgetBytes > capBytes
    ) {
      violations.push(
        `Deferred ${label} budget: budgetBytes must be a positive integer no greater than ${capBytes}.`
      );
    }
    if (
      typeof budgetConfig.justification !== 'string' ||
      budgetConfig.justification.trim() === ''
    ) {
      violations.push(
        `Deferred ${label} budget: justification must explain the configured ceiling.`
      );
    }
  }

  const deferredResources = new Set();
  if (isPlainRecord(assetManifest)) {
    for (const sourcePath of sources) {
      const builtPath = assetManifest[sourcePath];
      if (!isSafeBuiltAssetPath(builtPath)) {
        violations.push(
          `Deferred ${label} budget: manifest has no safe exact mapping for ${sourcePath}.`
        );
        continue;
      }
      if (!files.has(builtPath)) {
        violations.push(
          `Deferred ${label} budget: mapped asset ${sourcePath} → ${builtPath} is missing from apps/web/dist.`
        );
        continue;
      }
      const closure = resourceClosure(builtPath, files, {
        includeDynamicImports: true
      });
      for (const resource of closure.reached) deferredResources.add(resource);
      for (const reference of closure.missing) {
        violations.push(
          `Deferred ${label} budget: deferred asset references a missing dist resource (${reference}).`
        );
      }
    }
  }

  if (!files.has('index.html')) {
    violations.push(
      `Deferred ${label} budget: initial /index.html asset closure is missing.`
    );
  }
  const initialResources = files.has('index.html')
    ? resourceClosure('index.html', files).reached
    : new Set();
  const resources = [...deferredResources]
    .filter((path) => !initialResources.has(path) && !exclude.has(path))
    .sort();
  const bytes = resources.reduce(
    (sum, path) => sum + transferSizeOf(files.get(path)),
    0
  );

  if (
    Number.isSafeInteger(budgetBytes) &&
    budgetBytes > 0 &&
    bytes > budgetBytes
  ) {
    violations.push(
      `Deferred ${label} transfer is ${bytes} gzip bytes across ${resources.length} resources, exceeding the ${budgetBytes}-byte ceiling.`
    );
  }

  return {
    active: true,
    resources,
    bytes,
    budgetBytes,
    violations
  };
}

const UNBUDGETED_LIST =
  'apps/web/deferred-asset-budget.json 的 unbudgetedDynamicImports';

/**
 * 每個用 import() 載入的模組都要有人看著：不是在頁面初始載入裡、就是在某個延後
 * 載入的桶裡，兩者都不是就要列在具名的例外清單並寫理由。少了這一步，新增一個
 * 登入後就下載的模組不會讓任何數字變動，這道檢查會一直是綠的。
 *
 * 這裡只保證「看得見」，不訂上限；上限要先實測並登記在決策登記簿。
 *
 * @param budgeted 已經算進某個桶的 dist 路徑
 * @param exemptions 來源檔名 → 理由
 */
export function planDynamicImportReport(
  files,
  assetManifest,
  { budgeted = new Set(), exemptions } = {}
) {
  const sourceByBuiltPath = new Map(
    Object.entries(isPlainRecord(assetManifest) ? assetManifest : {}).map(
      ([source, builtPath]) => [builtPath, source]
    )
  );
  const sourceOf = (path) => sourceByBuiltPath.get(path) ?? path;

  const violations = [];
  const unreadable = new Set();
  const importers = new Map();
  for (const entryPath of files.keys()) {
    if (extensionOf(entryPath) !== '.html') continue;
    const initial = resourceClosure(entryPath, files).reached;
    const { reached } = resourceClosure(entryPath, files, {
      includeDynamicImports: true
    });
    for (const path of reached) {
      if (extensionOf(path) !== '.js') continue;
      const content = String(files.get(path));
      const targets = [...content.matchAll(DYNAMIC_IMPORT_SPECIFIER)].map(
        (match) => posix.normalize(posix.join(posix.dirname(path), match[2]))
      );
      if ([...content.matchAll(ANY_DYNAMIC_IMPORT)].length > targets.length)
        unreadable.add(sourceOf(path));
      for (const target of targets) {
        if (initial.has(target) || budgeted.has(target)) continue;
        const source = sourceOf(target);
        if (!importers.has(source)) importers.set(source, new Set());
        importers.get(source).add(sourceOf(path));
      }
    }
  }

  for (const source of [...unreadable].sort()) {
    violations.push(
      `${source}: 有一個 import() 看不出要載入哪個檔。請改成單純的相對路徑字串，例如 import('./modules/x.js')，下載量檢查才看得到它。`
    );
  }
  if (!isPlainRecord(exemptions)) {
    violations.push(`找不到 ${UNBUDGETED_LIST}（來源檔名對理由的物件）。`);
  }
  const reasons = isPlainRecord(exemptions) ? exemptions : {};
  for (const source of [...importers.keys()].sort()) {
    if (Object.hasOwn(reasons, source)) continue;
    violations.push(
      `${source}: 由 ${[...importers.get(source)].sort().join('、')} 用 import() 載入，但沒有任何下載量上限算到它。` +
        `登記方法：在 ${UNBUDGETED_LIST} 加一行 "${source}": "什麼時候會下載、為什麼先不訂上限"。` +
        '如果它很大、或一打開頁面就會下載，請改為訂上限：先實測大小，並寫進決策登記簿。'
    );
  }
  for (const [source, reason] of Object.entries(reasons)) {
    if (!importers.has(source)) {
      violations.push(
        `${source}: 已經不需要列在 ${UNBUDGETED_LIST}（沒有人用 import() 載入它，或已經有上限算到它），請刪掉這一行。`
      );
    } else if (typeof reason !== 'string' || reason.trim() === '') {
      violations.push(`${source}: 在 ${UNBUDGETED_LIST} 裡沒有寫理由。`);
    }
  }
  return { targets: [...importers.keys()].sort(), violations };
}

// 進入點掛載模組的方式，以及 build 注入的 preload 宣告。
const MODULE_SCRIPT = /<script\s+type="module"\s+src="(\/[^"]+\.js)"/g;
const MODULE_PRELOAD = /<link\s+rel="modulepreload"\s+href="(\/[^"]+)"/g;

/**
 * 一個進入點的模組圖有多深——也就是瀏覽器要跑幾趟連續往返才把程式碼收齊。
 *
 * 為什麼要量這個：位元組與請求數都看不見它。31 個模組分 5 波下載與分 1 波下載，
 * 位元組完全一樣、請求數完全一樣，但前者在行動網路上先付掉 4 趟 RTT 才開始執行。
 * 這正是 2026-07-26 稽核抓到的問題，而當時的預算全部是綠的。
 *
 * 深度 1 ＝ 解析 <head> 當下就能發現全部模組。`<link rel="modulepreload">` 讓
 * 整張圖在深度 1 就被宣告完；少宣告一個，那一個就退到它匯入者的下一層。
 *
 * 這也是為什麼這個檢查是**必要**而不是選配：per-entry bundling 已於 2026-07-26
 * 否決（逐檔可讀性優先），所以不會有後續改動來壓低請求數。preload 是永久解法，
 * 而永久解法需要一個閘門守著。
 */
export function moduleGraphDepth(entryPath, files) {
  const html = String(files.get(entryPath) ?? '');
  const entryModules = [...html.matchAll(MODULE_SCRIPT)].map((match) =>
    match[1].slice(1)
  );
  const preloaded = [...html.matchAll(MODULE_PRELOAD)].map((match) =>
    match[1].slice(1)
  );

  const depth = new Map();
  const queue = [];
  // HTML 直接宣告的（script 標籤與 preload）都在第一趟就被發現。
  for (const path of [...entryModules, ...preloaded]) {
    if (!files.has(path) || depth.has(path)) continue;
    depth.set(path, 1);
    queue.push(path);
  }
  while (queue.length > 0) {
    const path = queue.shift();
    for (const target of referencesOf(path, files.get(path))) {
      if (!files.has(target)) continue;
      const next = depth.get(path) + 1;
      if (depth.has(target) && depth.get(target) <= next) continue;
      depth.set(target, next);
      queue.push(target);
    }
  }

  const reachable = [...depth.keys()].filter(
    (path) => extensionOf(path) === '.js'
  );
  return {
    maxDepth: reachable.reduce(
      (max, path) => Math.max(max, depth.get(path)),
      0
    ),
    moduleCount: reachable.length,
    // 被匯入卻沒有 preload 宣告的模組：每一個都讓深度多一層。
    unpreloaded: reachable
      .filter((path) => !preloaded.includes(path))
      .filter((path) => !entryModules.includes(path))
      .sort()
  };
}

/**
 * 純核心：把「dist 檔案集合」＋「預算」算成每個進入點的資源摘要與違規清單。
 * 沒有 I/O，單元測試直接餵合成檔案集合。
 *
 * @param files Map<dist 相對 POSIX 路徑, string | Uint8Array>
 * @param budgets Lighthouse budget.json 陣列
 * @param transferSizeOf 傳輸大小函式（正式執行傳 gzip；測試可用原始長度）
 */
export function planBudgetReport(
  files,
  budgets,
  { transferSizeOf = (content) => Buffer.byteLength(content) } = {}
) {
  const entryPaths = [...files.keys()]
    .filter((path) => extensionOf(path) === '.html')
    .sort();

  const budgetFor = (entryPath) =>
    budgets.find((budget) => budget.path === `/${entryPath}`) ??
    budgets.find((budget) => budget.path === '*');

  const entries = entryPaths.map((entryPath) => {
    // 從 HTML 出發做傳遞閉包：HTML → css/js/圖，js → 相對匯入，css → url()。
    const { reached, missing } = resourceClosure(entryPath, files);

    const sizes = new Map();
    const counts = new Map();
    let totalBytes = 0;
    for (const path of reached) {
      const type = resourceTypeOf(path);
      const bytes = transferSizeOf(files.get(path));
      sizes.set(type, (sizes.get(type) ?? 0) + bytes);
      counts.set(type, (counts.get(type) ?? 0) + 1);
      totalBytes += bytes;
    }
    sizes.set('total', totalBytes);
    counts.set('total', reached.size);

    return {
      path: `/${entryPath}`,
      resources: [...reached].sort(),
      missing,
      sizes,
      counts,
      moduleGraph: moduleGraphDepth(entryPath, files),
      budget: budgetFor(entryPath)
    };
  });

  const violations = [];
  for (const entry of entries) {
    for (const reference of entry.missing) {
      violations.push(
        `${entry.path}: 參照了 dist 裡不存在的資源（${reference}）`
      );
    }
    if (entry.budget === undefined) {
      violations.push(
        `${entry.path}: 沒有對應的效能預算。新頁面必須在 performance-budget.json 裡明確定預算。`
      );
      continue;
    }
    // 2026-07-27（自動檢查缺口 F-5）：每個進入點都要說明它的數字是怎麼來的。
    //
    // 「預算調高必須留下理由與實測」先前只寫在 web-quality-gates 的表格裡，靠人
    // 記得去補。於是「改一個數字讓 CI 變綠」與「說明為什麼」之間沒有任何強制
    // 關係。這一條不能阻止有人隨手寫一句話，但它讓兩件事變成同一個動作，而且
    // 會出現在 code review 的 diff 裡。
    if (
      typeof entry.budget.justification !== 'string' ||
      entry.budget.justification.trim() === ''
    ) {
      violations.push(
        `${entry.path}: 預算沒有 justification。請寫明這些數字是怎麼來的（實測值？刻意的上限？調整過的理由？）。`
      );
    }
    const requireNumber = (budget, label) => {
      if (Number.isFinite(budget) && budget >= 0) return true;
      violations.push(
        `${entry.path}: ${label} 的上限必須是 0 以上的數字，現在是 ${JSON.stringify(budget)}；不是數字的上限永遠不會被超過。`
      );
      return false;
    };
    for (const { resourceType, budget } of entry.budget.resourceSizes ?? []) {
      if (!requireNumber(budget, `resourceSizes 的 ${resourceType}`)) continue;
      const actualKib = (entry.sizes.get(resourceType) ?? 0) / KIB;
      if (actualKib > budget) {
        violations.push(
          `${entry.path}: ${resourceType} 傳輸量 ${actualKib.toFixed(1)} KiB 超過預算 ${budget} KiB`
        );
      }
    }
    for (const { resourceType, budget } of entry.budget.resourceCounts ?? []) {
      if (!requireNumber(budget, `resourceCounts 的 ${resourceType}`)) continue;
      const actual = entry.counts.get(resourceType) ?? 0;
      if (actual > budget) {
        violations.push(
          `${entry.path}: ${resourceType} 請求數 ${actual} 超過預算 ${budget}`
        );
      }
    }
    // 往返深度：位元組與請求數都看不見它，但它決定「多久之後才開始執行」。
    const depthBudget = entry.budget.moduleGraph?.maxDiscoveryDepth;
    if (
      depthBudget !== undefined &&
      requireNumber(depthBudget, 'moduleGraph.maxDiscoveryDepth')
    ) {
      const { maxDepth, unpreloaded } = entry.moduleGraph;
      if (maxDepth > depthBudget) {
        violations.push(
          `${entry.path}: 模組圖往返深度 ${maxDepth} 超過預算 ${depthBudget}（少了 ${unpreloaded.length} 個 modulepreload：${unpreloaded.slice(0, 3).join('、')}${unpreloaded.length > 3 ? '…' : ''}）`
        );
      } else if (unpreloaded.length > 0) {
        // 深度還沒惡化，但已經有模組沒被宣告——下一個相依就會把它推到第二趟。
        violations.push(
          `${entry.path}: ${unpreloaded.length} 個模組沒有 modulepreload 宣告（${unpreloaded.slice(0, 3).join('、')}${unpreloaded.length > 3 ? '…' : ''}）`
        );
      }
    }
  }

  return { entries, violations };
}

async function collectFiles(root) {
  const files = new Map();
  const walk = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const absolute = join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(absolute);
        continue;
      }
      const key = relative(root, absolute).split(sep).join('/');
      files.set(key, await readFile(absolute));
    }
  };
  await walk(root);
  return files;
}

function formatKib(bytes) {
  return `${(bytes / KIB).toFixed(1)} KiB`;
}

async function main() {
  const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
  const distDir = join(repoRoot, 'apps', 'web', 'dist');
  const budgetPath = join(repoRoot, 'apps', 'web', 'performance-budget.json');
  const deferredBudgetPath = join(
    repoRoot,
    'apps',
    'web',
    'deferred-asset-budget.json'
  );
  const assetManifestPath = join(
    repoRoot,
    'apps',
    'web',
    'asset-manifest.json'
  );
  const businessViewSourcePath = join(
    repoRoot,
    'apps',
    'web',
    'public',
    DEFERRED_BUSINESS_FEATURE_SOURCE
  );

  let files;
  try {
    files = await collectFiles(distDir);
  } catch {
    console.error(
      'Performance budget check failed: apps/web/dist 不存在。請先執行 `corepack pnpm build`。'
    );
    process.exitCode = 1;
    return;
  }

  const budgets = JSON.parse(await readFile(budgetPath, 'utf8'));
  const { entries, violations: pageViolations } = planBudgetReport(
    files,
    budgets,
    {
      // 只有文字資產會被 Hosting 壓縮；圖片等二進位資產維持原始大小。
      transferSizeOf: (content) => gzipSync(content).length
    }
  );

  let assetManifest;
  try {
    assetManifest = JSON.parse(await readFile(assetManifestPath, 'utf8'));
  } catch {
    assetManifest = undefined;
  }
  let deferredBudget;
  let deferredBudgetSourcePresent = false;
  try {
    await access(deferredBudgetPath);
    deferredBudgetSourcePresent = true;
  } catch {
    // A source branch without config, manifest root, or business-view has no group.
  }
  try {
    deferredBudget = JSON.parse(await readFile(deferredBudgetPath, 'utf8'));
  } catch {
    deferredBudget = undefined;
  }
  let businessViewSourcePresent = false;
  try {
    await access(businessViewSourcePath);
    businessViewSourcePresent = true;
  } catch {
    // A source branch without the L3 business tab has no deferred group.
  }
  const featurePresent =
    businessViewSourcePresent ||
    deferredBudgetSourcePresent ||
    (isPlainRecord(assetManifest) &&
      Object.hasOwn(assetManifest, DEFERRED_BUSINESS_FEATURE_SOURCE)) ||
    BUSINESS_SECTION_MARKER.test(String(files.get('index.html') ?? ''));
  const common = {
    featurePresent,
    transferSizeOf: (content) => gzipSync(content).length
  };
  // 先量延後載入的那一桶，再從日曆 session 扣掉：client 裡的 import() 會被
  // 傳遞閉包走到，不扣就會算兩次。兩邊都用到的模組開機就載入，算在 session。
  const onDemandReport = planDeferredBusinessAssetReport(
    files,
    assetManifest,
    deferredBudget?.calendarOnDemand,
    {
      ...common,
      sources: CALENDAR_ON_DEMAND_ASSET_SOURCES,
      capBytes: CALENDAR_ON_DEMAND_GZIP_BUDGET_BYTES,
      exclude: staticallyLoaded(
        files,
        assetManifest,
        CALENDAR_SESSION_ASSET_SOURCES
      ),
      label: 'calendar on-demand tools'
    }
  );
  const noticesReport = planDeferredBusinessAssetReport(
    files,
    assetManifest,
    deferredBudget?.calendarNotices,
    {
      ...common,
      sources: CALENDAR_NOTICES_ASSET_SOURCES,
      capBytes: CALENDAR_NOTICES_GZIP_BUDGET_BYTES,
      label: 'calendar notices'
    }
  );
  const stepsReport = planDeferredBusinessAssetReport(
    files,
    assetManifest,
    deferredBudget?.calendarSteps,
    {
      ...common,
      sources: CALENDAR_STEPS_ASSET_SOURCES,
      capBytes: CALENDAR_STEPS_GZIP_BUDGET_BYTES,
      label: 'calendar steps'
    }
  );
  const signInReport = planDeferredBusinessAssetReport(
    files,
    assetManifest,
    deferredBudget?.signIn,
    {
      ...common,
      sources: SIGN_IN_ASSET_SOURCES,
      capBytes: SIGN_IN_GZIP_BUDGET_BYTES,
      label: 'sign-in page'
    }
  );
  const calendarReport = planDeferredBusinessAssetReport(
    files,
    assetManifest,
    deferredBudget?.calendarSession,
    {
      ...common,
      sources: CALENDAR_SESSION_ASSET_SOURCES,
      capBytes: CALENDAR_SESSION_GZIP_BUDGET_BYTES,
      exclude: new Set([
        ...onDemandReport.resources,
        ...noticesReport.resources,
        ...stepsReport.resources,
        ...signInReport.resources
      ]),
      label: 'calendar session'
    }
  );
  const businessReport = planDeferredBusinessAssetReport(
    files,
    assetManifest,
    deferredBudget?.businessTab,
    {
      ...common,
      exclude: new Set([
        ...calendarReport.resources,
        ...onDemandReport.resources,
        ...noticesReport.resources,
        ...stepsReport.resources,
        ...signInReport.resources
      ])
    }
  );
  // 工作臺（刪除預約）與商務分頁共用；工作臺把它交給商務分頁，不由商務分頁 import，
  // 所以另立一桶。別的桶已算過的模組（例如 taipei-time.js）不重算。
  const stepUpReport = planDeferredBusinessAssetReport(
    files,
    assetManifest,
    deferredBudget?.staffStepUp,
    {
      ...common,
      sources: STAFF_STEP_UP_ASSET_SOURCES,
      capBytes: STAFF_STEP_UP_GZIP_BUDGET_BYTES,
      exclude: new Set([
        ...calendarReport.resources,
        ...onDemandReport.resources,
        ...noticesReport.resources,
        ...stepsReport.resources,
        ...signInReport.resources,
        ...businessReport.resources
      ]),
      label: 'staff step-up'
    }
  );
  const deferredReports = [
    ['Calendar session', calendarReport],
    ['Calendar on-demand tools', onDemandReport],
    ['Calendar notices', noticesReport],
    ['Calendar steps', stepsReport],
    ['Sign-in page', signInReport],
    ['Business tab', businessReport],
    ['Staff step-up', stepUpReport]
  ];
  const dynamicReport = planDynamicImportReport(files, assetManifest, {
    budgeted: new Set([
      ...[
        ...CALENDAR_SESSION_ASSET_SOURCES,
        ...CALENDAR_ON_DEMAND_ASSET_SOURCES,
        ...CALENDAR_NOTICES_ASSET_SOURCES,
        ...CALENDAR_STEPS_ASSET_SOURCES,
        ...SIGN_IN_ASSET_SOURCES,
        ...BUSINESS_TAB_ASSET_SOURCES,
        ...STAFF_STEP_UP_ASSET_SOURCES
      ].map((source) => assetManifest?.[source]),
      ...deferredReports.flatMap(([, { resources }]) => resources)
    ]),
    exemptions: deferredBudget?.unbudgetedDynamicImports
  });
  const violations = [
    ...pageViolations,
    ...dynamicReport.violations,
    ...calendarReport.violations,
    ...onDemandReport.violations,
    ...noticesReport.violations,
    ...stepsReport.violations,
    ...signInReport.violations,
    ...businessReport.violations,
    ...stepUpReport.violations
  ];

  const report = process.argv.includes('--report');
  if (report || violations.length > 0) {
    for (const entry of entries) {
      console.log(`\n${entry.path}`);
      for (const type of [
        'document',
        'script',
        'stylesheet',
        'image',
        'font'
      ]) {
        if (!entry.sizes.has(type)) continue;
        console.log(
          `  ${type.padEnd(11)} ${String(entry.counts.get(type)).padStart(3)} 個 ${formatKib(entry.sizes.get(type)).padStart(10)}`
        );
      }
      console.log(
        `  ${'total'.padEnd(11)} ${String(entry.counts.get('total')).padStart(3)} 個 ${formatKib(entry.sizes.get('total')).padStart(10)}`
      );
    }
    for (const [name, deferredReport] of deferredReports) {
      if (!deferredReport.active) continue;
      const budgetLabel =
        deferredReport.budgetBytes === undefined
          ? 'invalid/missing ceiling'
          : `${deferredReport.budgetBytes} B ceiling`;
      console.log(
        `\nDeferred ${name}: ${deferredReport.bytes} gzip B across ${deferredReport.resources.length} resources (${budgetLabel})`
      );
      for (const resource of deferredReport.resources)
        console.log(`  ${resource}`);
    }
    console.log(
      `\n用 import() 載入、沒有上限的模組（${dynamicReport.targets.length} 個）`
    );
    for (const source of dynamicReport.targets) console.log(`  ${source}`);
  }

  if (violations.length > 0) {
    console.error('\nPerformance budget check failed:');
    for (const violation of violations) console.error(`- ${violation}`);
    process.exitCode = 1;
  } else {
    console.log(
      `\nPerformance budget check passed (${entries.length} 個進入點，gzip 傳輸量）.`
    );
  }
}

if (isDirectRun(import.meta.url)) {
  await main();
}
