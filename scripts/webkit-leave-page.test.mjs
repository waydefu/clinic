import { EventEmitter } from 'node:events';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hold } from '../tests/e2e/support/hold.ts';
import { finishDownloadsBeforeLeaving } from '../tests/e2e/support/test.ts';

function fakePage() {
  const page = new EventEmitter();
  page.left = [];
  page.load = () => {};
  page.at = 'about:blank';
  page.url = () => page.at;
  // 現在掛著的攔截，以及每次換頁當下掛著幾個。
  page.routes = [];
  page.routesWhenLeaving = [];
  page.route = async (url, handler) => {
    page.routes.push({ url, handler });
  };
  page.unroute = async (url, handler) => {
    page.routes = page.routes.filter(
      (route) => route.url !== url || route.handler !== handler
    );
  };
  page.goto = async (url) => {
    page.routesWhenLeaving.push(page.routes.length);
    page.left.push({ url, at: Date.now() });
    page.load();
    page.at = url;
  };
  page.reload = async () => {
    page.routesWhenLeaving.push(page.routes.length);
    page.left.push({ url: 'reload', at: Date.now() });
  };
  for (const name of ['goBack', 'goForward'])
    page[name] = async () => {
      page.routesWhenLeaving.push(page.routes.length);
      page.left.push({ url: name, at: Date.now() });
    };
  page.evaluate = async () => {};
  finishDownloadsBeforeLeaving(page);
  return page;
}

function download(page, startsAt, endsAt) {
  const request = { isNavigationRequest: () => false };
  setTimeout(() => page.emit('request', request), startsAt);
  if (endsAt !== undefined)
    setTimeout(() => page.emit('requestfinished', request), endsAt);
}

describe('WebKit 測試離開一頁之前', () => {
  beforeEach(() => vi.useFakeTimers({ now: 0 }));
  afterEach(() => vi.useRealTimers());

  it('第一次開頁不等', async () => {
    const page = fakePage();
    await page.goto('/staff');
    expect(page.left).toEqual([{ url: '/staff', at: 0 }]);
  });

  it('下載結束後隔一小段時間才開始的下一批，也會等它載完', async () => {
    const page = fakePage();
    download(page, 0, 20);
    // 員工頁的「今日提醒」等登入動畫收掉才載入，實測隔了 0.23 秒。
    download(page, 254, 300);
    await vi.advanceTimersByTimeAsync(221);
    const leaving = page.goto('/staff');
    await vi.advanceTimersByTimeAsync(3_000);
    await leaving;
    expect(page.left).toHaveLength(1);
    expect(page.left[0].at).toBeGreaterThanOrEqual(300);
  });

  it.each(['goBack', 'goForward'])(
    '%s 也等下載結束：維護者工具頁載完 0.13 秒後才載「今日提醒」',
    async (leave) => {
      const page = fakePage();
      download(page, 0, 20);
      download(page, 150, 190);
      await vi.advanceTimersByTimeAsync(140);
      const leaving = page[leave]();
      await vi.advanceTimersByTimeAsync(3_000);
      await leaving;
      expect(page.left).toHaveLength(1);
      expect(page.left[0].at).toBeGreaterThanOrEqual(190);
    }
  );

  it('早就沒有下載的頁面直接離開', async () => {
    const page = fakePage();
    download(page, 0, 20);
    await vi.advanceTimersByTimeAsync(1_000);
    await page.reload();
    expect(page.left).toEqual([{ url: 'reload', at: 1_000 }]);
  });

  it('已經載好的頁面，漏報結束的開頁請求不算還在下載', async () => {
    const page = fakePage();
    const load = page.load;
    page.load = () => {
      load();
      page.emit('request', { isNavigationRequest: () => true });
    };
    await page.goto('/staff');
    await vi.advanceTimersByTimeAsync(1_000);
    const leaving = page.goto('/staff#overview');
    await vi.advanceTimersByTimeAsync(5_000);
    await leaving;
    expect(page.left[1].at).toBe(1_000);
  });

  it('離開之後不再等上一頁的請求', async () => {
    const page = fakePage();
    download(page, 0);
    await vi.advanceTimersByTimeAsync(100);
    const leaving = page.goto('/staff');
    await vi.advanceTimersByTimeAsync(5_000);
    await leaving;
    await page.reload();
    expect(page.left.map(({ at }) => at)).toEqual([3_100, 5_100]);
  });

  it('故意扣住不回的請求最多等 3 秒', async () => {
    const page = fakePage();
    download(page, 0);
    await vi.advanceTimersByTimeAsync(100);
    const leaving = page.goto('/staff');
    await vi.advanceTimersByTimeAsync(5_000);
    await leaving;
    expect(page.left).toEqual([{ url: '/staff', at: 3_100 }]);
  });

  it('用 `hold` 扣住的不等，其他下載照樣等；放行以後就和一般的一樣', async () => {
    const page = fakePage();
    const request = { isNavigationRequest: () => false };
    let release;
    page.emit('request', request);
    void hold(
      { request: () => request },
      new Promise((resolve) => (release = resolve))
    );
    download(page, 100, 700);
    await vi.advanceTimersByTimeAsync(200);
    const leaving = page.goto('/staff');
    await vi.advanceTimersByTimeAsync(5_000);
    await leaving;
    // 另一個下載 700 毫秒結束，再安靜半秒。
    expect(page.left[0].at).toBeGreaterThanOrEqual(1_200);
    expect(page.left[0].at).toBeLessThan(1_300);

    page.emit('request', request);
    release();
    await vi.advanceTimersByTimeAsync(0);
    const again = page.reload();
    await vi.advanceTimersByTimeAsync(5_000);
    await again;
    expect(page.left[1].at).toBe(5_200 + 3_000);
  });
});

describe('WebKit 新分頁第一次開頁', () => {
  it('開頁當下掛著一個攔截，但不經手任何請求，開完就拿掉', async () => {
    const page = fakePage();
    let hung = [];
    page.load = () => (hung = page.routes.map(({ url }) => url));
    await page.goto('/staff');
    expect(page.routesWhenLeaving).toEqual([1]);
    expect(hung).toEqual(['about:nothing']);
    expect(page.routes).toEqual([]);
  });

  it('換到新的一頁就拿掉，不等它載完', async () => {
    const page = fakePage();
    let loading;
    page.load = () => {
      page.emit('framenavigated', {});
      loading = page.routes.length;
    };
    await page.goto('/staff');
    expect(loading).toBe(0);
    expect(page.listenerCount('framenavigated')).toBe(0);
  });

  it('測試自己先註冊的攔截留著', async () => {
    const page = fakePage();
    const own = { url: '**/v1/**', handler: () => {} };
    await page.route(own.url, own.handler);
    await page.goto('/staff');
    expect(page.routesWhenLeaving).toEqual([2]);
    expect(page.routes).toEqual([own]);
  });

  it('開頁失敗也會拿掉，錯誤照原樣丟出；還停在空白頁就再掛一次', async () => {
    const page = fakePage();
    page.load = () => {
      throw new Error('page.goto: Timeout 30000ms exceeded.');
    };
    await expect(page.goto('/staff')).rejects.toThrow('page.goto: Timeout');
    expect(page.routes).toEqual([]);
    expect(page.listenerCount('framenavigated')).toBe(0);
    page.load = () => {};
    await page.goto('/staff');
    expect(page.routesWhenLeaving).toEqual([1, 1]);
    expect(page.routes).toEqual([]);
  });

  it('分頁已經關掉、攔截拿不掉時，丟出的仍是開頁的錯誤', async () => {
    const page = fakePage();
    page.load = () => {
      page.unroute = async () => {
        throw new Error('page.unroute: Target page has been closed');
      };
      throw new Error('page.goto: Test timeout of 30000ms exceeded.');
    };
    await expect(page.goto('/staff')).rejects.toThrow('page.goto: Test');
    expect(page.routesWhenLeaving).toEqual([1]);
  });

  it('瀏覽器晚回覆時，等攔截真的拿掉才算開完：測試接著掛的不會被清掉', async () => {
    const page = fakePage();
    // Playwright 收到回覆後才把攔截清單整份換掉；找不到要拿掉的那一個就立刻返回。
    page.unroute = async (url, handler) => {
      const kept = page.routes.filter(
        (route) => route.url !== url || route.handler !== handler
      );
      if (page.unrouting) return;
      page.unrouting = true;
      await new Promise((resolve) => setTimeout(resolve, 20));
      page.routes = kept;
    };
    page.load = () => page.emit('framenavigated');
    const mine = () => {};
    await page.goto('/staff');
    await page.route('**/v1/bookings', mine);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(page.routes).toEqual([{ url: '**/v1/bookings', handler: mine }]);
  });

  it('之後換頁、重新整理、上一頁、下一頁都不掛', async () => {
    const page = fakePage();
    await page.goto('/staff');
    await page.goto('/booking');
    await page.reload();
    await page.goBack();
    await page.goForward();
    expect(page.routesWhenLeaving).toEqual([1, 0, 0, 0, 0]);
  });

  it('只看分頁現在是不是空白頁：已經有內容的彈出分頁不掛', async () => {
    const blank = fakePage();
    const popup = fakePage();
    popup.at = 'http://127.0.0.1:3210/privacy';
    await blank.goto('/staff');
    await popup.goto('/staff');
    expect(blank.routesWhenLeaving).toEqual([1]);
    expect(popup.routesWhenLeaving).toEqual([0]);
  });
});

// 每條測試的瀏覽器一開始就是空的：開頁之後「清空再重新載入」沒有用，還會在下載途中換頁，
// WebKit 偶爾就卡住（同檔開頭的 #861）。

/** 測試、beforeEach 與幫手函式照順序做的事：開哪一頁、清空、重新載入。 */
const STORAGE = /(?:local|session)Storage$/;
const isFunction = (node) =>
  ts.isArrowFunction(node) ||
  ts.isFunctionExpression(node) ||
  ts.isFunctionDeclaration(node);
/** `test(…)`、`test.only(…)`、`test.beforeEach(…)` 這些呼叫的名字；不是就回 undefined。 */
const testCall = (node) =>
  ts.isCallExpression(node)
    ? /^test(?:\.(\w+))?$/.exec(node.expression.getText())
    : null;

/**
 * 同一條測試裡，清空儲存之後又重新載入、或再開一次同一頁的地方，每一處算一次。看的是先後，不管
 * 中間夾了什麼、有沒有包成函式（同一個檔裡的，或從 `support/` 匯入的）、寫在哪個呼叫裡面。
 * 認不出來的：把函式放在物件裡或當參數傳、不用 `clear()` 一個一個刪、開的網址每次重新組。
 */
function clearedThenOpened(name, sources, parsed = new Map()) {
  const parse = (file) => {
    if (parsed.has(file)) return parsed.get(file);
    const text = sources(file);
    const functions = new Map();
    const entry = { file, functions, imports: new Map(), root: undefined };
    parsed.set(file, entry);
    if (text === undefined) return entry;
    entry.root = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const visit = (node) => {
      if (ts.isFunctionDeclaration(node) && node.name && node.body)
        functions.set(node.name.text, node);
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer &&
        isFunction(node.initializer)
      )
        functions.set(node.name.text, node.initializer);
      if (
        ts.isImportDeclaration(node) &&
        node.moduleSpecifier.text.startsWith('.') &&
        node.importClause?.namedBindings?.elements
      ) {
        const from = posix
          .join(posix.dirname(file), node.moduleSpecifier.text)
          .replace(/(\.js|\.ts)?$/, '.ts');
        for (const one of node.importClause.namedBindings.elements)
          entry.imports.set(one.name.text, [
            from,
            (one.propertyName ?? one.name).text
          ]);
      }
      ts.forEachChild(node, visit);
    };
    visit(entry.root);
    return entry;
  };
  const lookUp = (entry, called) => {
    if (entry.functions.has(called))
      return [entry, entry.functions.get(called)];
    const [from, original] = entry.imports.get(called) ?? [];
    if (from === undefined) return [];
    const there = parse(from);
    return [there, there.functions.get(original)];
  };
  const steps = (entry, body, inside = []) => {
    const found = [];
    const at = (node, kind, page) =>
      found.push({ kind, page, file: entry.file, at: node.getStart() });
    const visit = (node) => {
      // 有名字的函式：叫到的時候才算。
      if (
        ts.isFunctionDeclaration(node) ||
        (ts.isVariableDeclaration(node) &&
          node.initializer &&
          isFunction(node.initializer))
      )
        return;
      if (!ts.isCallExpression(node)) return ts.forEachChild(node, visit);
      const callee = node.expression;
      const method = ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : undefined;
      // 每次開頁之前先跑的，本來就在載入之前。
      if (method === 'addInitScript') return undefined;
      ts.forEachChild(node, visit);
      if (method === 'clear' && STORAGE.test(callee.expression.getText()))
        at(node, 'clear');
      else if (method === 'reload') at(node, 'reload');
      else if (method === 'goto')
        at(node, 'open', node.arguments[0]?.getText().replace(/#[^'"`]*/, ''));
      // 直接叫，或整個函式交給別人叫（`page.evaluate(wipe)`）。
      for (const one of [callee, ...node.arguments]) {
        if (!ts.isIdentifier(one)) continue;
        const [there, target] = lookUp(entry, one.text);
        if (target !== undefined && !inside.includes(target))
          found.push(...steps(there, target.body, [...inside, target]));
      }
      return undefined;
    };
    visit(body);
    return found;
  };
  const entry = parse(name);
  const places = new Map();
  const review = (sequence) => {
    let page;
    let cleared;
    for (const step of sequence) {
      if (step.kind === 'clear') cleared = step;
      else {
        const same = step.kind === 'reload' || step.page === page;
        if (cleared !== undefined && same)
          places.set(`${step.file}:${step.at}`, step.file);
        cleared = undefined;
        if (step.kind === 'open') page = step.page;
      }
    }
  };
  // 外層的 beforeEach 先做，再做測試自己的。
  const visit = (node, before) => {
    if (ts.isBlock(node) || ts.isSourceFile(node)) {
      const own = node.statements.flatMap((statement) => {
        const call = ts.isExpressionStatement(statement)
          ? statement.expression
          : undefined;
        return call !== undefined && testCall(call)?.[1] === 'beforeEach'
          ? steps(entry, call.arguments.at(-1).body)
          : [];
      });
      before = [...before, ...own];
    }
    const kind = testCall(node);
    if (kind && ['only', 'skip', 'fixme', undefined].includes(kind[1])) {
      const body = node.arguments.at(-1);
      if (body && isFunction(body))
        review([...before, ...steps(entry, body.body)]);
    }
    ts.forEachChild(node, (child) => visit(child, before));
  };
  if (entry.root !== undefined) visit(entry.root, []);
  // 幫手函式自己裡面就有的，沒有人叫也算。
  for (const helper of entry.functions.values())
    if (helper.body) review(steps(entry, helper.body, [helper]));
  return [...places.values()];
}

/** 真的需要的，每一處一個理由。 */
const NEEDED = {
  'support/workbench.ts': ['先看有沒有殘留，真的有才清掉並重新載入'],
  'patient-booking.spec.ts': [
    '開頁之後才把時鐘撥到週五傍晚，要重新載入才用新的時間畫時段',
    '開頁之後才把時鐘撥到月中，要重新載入才用新的時間畫時段',
    '同一條測試換第二個寬度，清掉前一次填到一半的進度'
  ],
  'performance.spec.ts': ['量的就是第二次載入的時間'],
  'privacy-policy.spec.ts': [
    '清空之後放進舊版的資料，重新載入才看得到新版怎麼清掉它們'
  ],
  'workbench-lifecycle.spec.ts': [
    '清掉登入再重新載入，看沒登入時打開工作臺的樣子',
    '清掉登入再重新載入，看讀資料失敗時的登入畫面'
  ]
};

describe('開頁之後不多載入一次', () => {
  const tests = new URL('../tests/e2e/', import.meta.url);
  const read = (file) => {
    const path = new URL(file, tests);
    return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
  };

  it('「清空 → 重新載入」只有名單上那幾處', () => {
    const counted = {};
    const parsed = new Map();
    const files = readdirSync(tests, { recursive: true, encoding: 'utf8' });
    for (const name of files.filter((file) => file.endsWith('.ts')))
      for (const file of clearedThenOpened(name, read, parsed))
        // 幫手函式裡的只在它自己的檔算，不跟著每個用到的檔再算一次。
        if (file === name) counted[file] = (counted[file] ?? 0) + 1;
    expect(counted).toEqual(
      Object.fromEntries(
        Object.entries(NEEDED).map(([file, why]) => [file, why.length])
      )
    );
  });

  const CLEAR = 'await page.evaluate(() => localStorage.clear());';
  const inTest = (body, outside = '') =>
    `${outside}\ntest('甲', async ({ page }) => {\n  await page.goto('/staff');\n  ${body}\n});`;
  const found = (source, support) =>
    clearedThenOpened('甲.spec.ts', (file) =>
      file === '甲.spec.ts' ? source : support
    ).length;

  it.each([
    ['緊接著重新載入', inTest(`${CLEAR}\nawait page.reload();`)],
    ['中間夾一行', inTest(`${CLEAR}\nawait seed(page);\nawait page.reload();`)],
    [
      '中間放註解',
      inTest(`${CLEAR}\n// 說明\n/* 再說明 */\nawait page.reload();`)
    ],
    ['用 goto 開同一頁', inTest(`${CLEAR}\nawait page.goto('/staff#week');`)],
    [
      '清空包成函式',
      inTest(
        'await wipe(page);\nawait page.reload();',
        `const wipe = async (page) => { ${CLEAR} };`
      )
    ],
    [
      '兩步都包在函式裡',
      inTest(
        'await fresh(page);',
        `async function fresh(page) { ${CLEAR} await page.reload(); }`
      )
    ],
    [
      '函式整個交給 evaluate',
      inTest(
        'await page.evaluate(wipe);\nawait page.reload();',
        'const wipe = () => sessionStorage.clear();'
      )
    ],
    [
      '寫在 evaluate 裡面，前後還有別的',
      inTest(
        "await page.evaluate(() => {\n  window.localStorage.clear();\n  localStorage.setItem('a', 'b');\n});\nawait page.reload({ waitUntil: 'load' });"
      )
    ],
    [
      '重新載入也寫在 evaluate 裡面',
      inTest(
        'await page.evaluate(() => { sessionStorage.clear(); location.reload(); });'
      )
    ],
    [
      '開頁寫在 beforeEach',
      `test.beforeEach(async ({ page }) => { await page.goto('/staff'); });\ntest('甲', async ({ page }) => { ${CLEAR} await page.goto('/staff'); });`
    ]
  ])('擋得住：%s', (_name, source) => {
    expect(found(source)).toBe(1);
  });
  it('擋得住：清空的函式從 support/ 匯入', () => {
    expect(
      found(
        inTest(
          'await wipe(page);\nawait page.reload();',
          "import { wipe } from './support/wipe.js';"
        ),
        `export async function wipe(page) { ${CLEAR} }`
      )
    ).toBe(1);
  });

  it.each([
    ['清空之後開的是另一頁', inTest(`${CLEAR}\nawait page.goto('/booking');`)],
    ['重新載入之後才清空', inTest(`await page.reload();\n${CLEAR}`)],
    [
      '每次開頁之前先清空',
      inTest(
        'await page.addInitScript(() => localStorage.clear());\nawait page.reload();'
      )
    ],
    [
      '清空和重新載入在兩條測試裡',
      `${inTest(CLEAR)}\n${inTest('await page.reload();')}`
    ]
  ])('不誤擋：%s', (_name, source) => {
    expect(found(source)).toBe(0);
  });
});
