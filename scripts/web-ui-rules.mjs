// 工作臺 UI 守衛的純判斷邏輯。
//
// `check-web-ui.mjs` 有 1000 行以上，而且從第一行就開始讀檔、把結果推進一個
// 模組層級的 `failures` 陣列——被 import 就會整個跑起來，沒辦法測。這裡抽出的是
// 那道 gate 真正在判斷的東西：文字比對怎麼正規化、注入的 input 要滿足什麼、
// id 有沒有重複。判斷邏輯出錯時 gate 不會噴錯，只會安靜地不再擋任何事。

/**
 * 比對前先移除所有空白。
 *
 * 這些斷言描述的是「必須存在哪一種寫法」，不是「必須排成哪一種版面」。比對原始
 * 文字會把原始碼釘死在某一種格式上，之後連跑一次 formatter 都會讓 gate 變紅。
 */
export function normalizeWhitespace(value) {
  return String(value).replace(/\s+/gu, '');
}

export function containsNormalized(source, text) {
  return normalizeWhitespace(source).includes(normalizeWhitespace(text));
}

/**
 * 依一組要求檢查來源，回傳所有未滿足的描述。
 *
 * `mode` 只有兩種：`require` 是「這個寫法必須在場」，`refuse` 是「這個寫法一旦
 * 回來就是退步」。反向守衛不可省略——光要求正確寫法在場，擋不住有人在旁邊又加
 * 一份錯的。
 */
export function reviewTextRequirements(source, requirements) {
  const failures = [];
  for (const { text, description, mode = 'require' } of requirements) {
    const present = containsNormalized(source, text);
    if (mode === 'require' && !present) failures.push(description);
    if (mode === 'refuse' && present) failures.push(description);
  }
  return failures;
}

/**
 * 由 JS 注入的 `<input>` 必須遵守兩條規則。
 *
 * 兩份客戶端都用 `Object.fromEntries(querySelectorAll('[id]'))` 建 elements 表，
 * 所以注入的 input 帶 id 會靜默覆蓋掉同名控制項（2026-07-25 實際發生過）。而沒有
 * `name` 或 `data-*` 繫結的 input，值沒有任何辦法被讀出來——一個看得到卻收不到的
 * 欄位。呼叫端插入的繫結（`${...}`）不在判斷範圍內，因為那時繫結還沒成形。
 */
export function reviewInjectedInputs(name, source) {
  const failures = [];
  for (const match of String(source).matchAll(/<input\b[^>]*>/giu)) {
    const tag = match[0];
    if (/\bid=/u.test(tag)) {
      failures.push(
        `${name} injects an <input> carrying an id. Ids are global, and both clients build their element map from every [id] — a collision silently replaces a control.`
      );
    }
    if (!tag.includes('${') && !/\b(?:name|data-[a-z-]+)=/u.test(tag)) {
      failures.push(
        `${name} injects an <input> with no name or data-* binding, so nothing can read its value: ${tag.slice(0, 60)}…`
      );
    }
  }
  return failures;
}

/**
 * 同一份 HTML 裡重複的 id。
 *
 * 在這個專案不是小瑕疵：後出現的那個會直接蓋掉前一個，於是某個控制項被悄悄換成
 * 另一個元素，沒有錯誤訊息，只有讀到 undefined 或寫錯地方。
 */
export function duplicateIds(html) {
  const seen = new Set();
  const duplicates = new Set();
  for (const match of String(html).matchAll(/\sid="([^"]+)"/gu)) {
    const id = match[1];
    if (seen.has(id)) duplicates.add(id);
    seen.add(id);
  }
  return [...duplicates];
}

// The policy requires the same shared implementation, not eager loading it.
// Only its literal path is admissible; retain the native confirm prohibition.
export function usesSharedConfirmDialog(source) {
  return (
    !/window\.confirm/.test(source) &&
    (containsNormalized(source, "from './modules/confirm-dialog.js'") ||
      containsNormalized(source, "await import('./modules/confirm-dialog.js')"))
  );
}

/**
 * 一個 HTML 標籤的屬性（名稱一律小寫）。值可以用雙引號、單引號或不加引號；
 * `data-name` 是另一個屬性，不會被當成 `name`。
 */
export function tagAttributes(tag) {
  const attributes = new Map();
  const body = String(tag)
    .replace(/^<[a-z]+/iu, '')
    .replace(/\/?>$/u, '');
  for (const match of body.matchAll(
    /([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu
  ))
    attributes.set(
      match[1].toLowerCase(),
      match[2] ?? match[3] ?? match[4] ?? ''
    );
  return attributes;
}

function metaContent(html, name) {
  for (const tag of String(html).matchAll(/<meta\b[^>]*>/giu)) {
    const attributes = tagAttributes(tag[0]);
    if (attributes.get('name')?.toLowerCase() === name)
      return attributes.get('content');
  }
  return undefined;
}

/**
 * 頁面連結的同站樣式表，回傳相對於網站根目錄的路徑。屬性順序、`media`、
 * 引號與 `./`、`/` 開頭都不影響；外站樣式表不在這個 repo，不回傳。
 */
export function linkedStylesheets(html) {
  const names = [];
  for (const tag of String(html).matchAll(/<link\b[^>]*>/giu)) {
    const attributes = tagAttributes(tag[0]);
    const rel = (attributes.get('rel') ?? '').toLowerCase().split(/\s+/u);
    const href = attributes.get('href');
    if (!rel.includes('stylesheet') || !href) continue;
    if (/^(?:[a-z]+:)?\/\//iu.test(href)) continue;
    names.push(href.replace(/[?#].*$/u, '').replace(/^(?:\.\/|\/)+/u, ''));
  }
  return names;
}

/**
 * 組出安全區檢查要看的頁面：每一頁連同它載入的樣式表（`<link>` 加上程式動態
 * 載入的 `dynamic[頁名]`）。被連結卻不存在的樣式表回報為發現，不讓檢查當掉；
 * 有 viewport meta 卻一份樣式表都找不到的頁面也回報——什麼都沒掃到的綠燈
 * 比紅燈更糟。
 *
 * @param {{ name: string, html: string }[]} htmlPages
 * @param {Map<string, string>} stylesheets 樣式表路徑 → 內容
 * @param {Record<string, string[]>} dynamic
 */
export function safeAreaPages(htmlPages, stylesheets, dynamic = {}) {
  const pages = [];
  const failures = [];
  for (const { name, html } of htmlPages) {
    const sheets = [];
    for (const sheet of [...linkedStylesheets(html), ...(dynamic[name] ?? [])])
      if (stylesheets.has(sheet))
        sheets.push({ name: sheet, css: stylesheets.get(sheet) });
      else
        failures.push(
          `${name} 載入的樣式表 ${sheet} 不存在，安全區檢查無法涵蓋它。`
        );
    if (metaContent(html, 'viewport') !== undefined && sheets.length === 0)
      failures.push(
        `${name} 有 viewport meta，卻找不到任何樣式表；安全區檢查等於沒有掃。`
      );
    pages.push({ name, html, stylesheets: sheets });
  }
  return { pages, failures };
}

/**
 * 安全區（docs/design/art-layout-standard.md LAY-A1）。
 *
 * 沒有 `viewport-fit=cover` 時 Safari 自己把內容讓出瀏海與圓角，`env()` 可有可無；
 * 頁面一旦宣告 cover，或把狀態列設成 `black-translucent`（主畫面模式），內容就會
 * 延伸到那些區域底下。這時每一條固定或黏住（含 `-webkit-sticky`）的規則都必須
 * 在同一條規則裡用 `env(safe-area-inset-*)`，直接寫或經由值含 env() 的自訂屬性
 * （`var(--…)`）都算；否則頂列、底列、sticky 狀態列會被瀏海或狀態列蓋住。
 *
 * @param {{ name: string, html: string, stylesheets: { name: string, css: string }[] }[]} pages
 */
export function reviewSafeArea(pages) {
  const failures = [];
  for (const { name, html, stylesheets } of pages) {
    const cover = /viewport-fit\s*=\s*cover/iu.test(
      metaContent(html, 'viewport') ?? ''
    );
    const translucent =
      metaContent(html, 'apple-mobile-web-app-status-bar-style') ===
      'black-translucent';
    if (!cover && !translucent) continue;
    const reason = cover ? 'viewport-fit=cover' : 'black-translucent';
    const sheets = stylesheets.map((sheet) => ({
      name: sheet.name,
      css: sheet.css.replace(/\/\*[\s\S]*?\*\//gu, '')
    }));
    // 值（直接或經由其他自訂屬性）含 env(safe-area-inset-*) 的自訂屬性。
    const declarations = sheets.flatMap((sheet) => [
      ...sheet.css.matchAll(/(--[\w-]+)\s*:\s*([^;{}]+)/gu)
    ]);
    const insetProperties = new Set();
    for (let grew = true; grew;) {
      grew = false;
      for (const [, property, value] of declarations) {
        if (insetProperties.has(property)) continue;
        const refersToInset =
          value.includes('env(safe-area-inset-') ||
          [...value.matchAll(/var\(\s*(--[\w-]+)/gu)].some((match) =>
            insetProperties.has(match[1])
          );
        if (refersToInset) {
          insetProperties.add(property);
          grew = true;
        }
      }
    }
    const insets = (body) =>
      body.includes('env(safe-area-inset-') ||
      [...body.matchAll(/var\(\s*(--[\w-]+)/gu)].some((match) =>
        insetProperties.has(match[1])
      );
    for (const sheet of sheets)
      for (const [, selector, body] of sheet.css.matchAll(
        /([^{}]+)\{([^{}]*)\}/gu
      )) {
        if (!/position\s*:\s*(?:fixed|(?:-webkit-)?sticky)\b/iu.test(body))
          continue;
        if (insets(body)) continue;
        failures.push(
          `${name} 宣告了 ${reason}，但 ${sheet.name} 的 \`${selector.trim()}\` 固定或黏住卻沒有 env(safe-area-inset-*)；內容會被瀏海或狀態列蓋住（LAY-A1）。`
        );
      }
  }
  return failures;
}
