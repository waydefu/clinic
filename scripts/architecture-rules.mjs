// 架構守衛的純判斷邏輯。
//
// `check-architecture.mjs` 的流程全部在 top-level 執行（讀檔、走目錄、寫
// process.exitCode），直接 import 會執行整道 gate；CLI 的故障測試因此以
// filesystem mock 覆蓋讀取邊界。純判斷邏輯抽到這裡，普通測試不需觸及 I/O——
// 這與 `unrouted-inventory.mjs` 的拆法一致。
//
// 這裡的每一個函式都不碰檔案系統，輸入是字串或已讀好的檔案清單。
import { posix } from 'node:path';
import ts from 'typescript';

/**
 * 移除註解，但**保留字串內容**。
 *
 * 「這個檔案有沒有自己重寫一份 domain 規則」的守衛是靠字面比對；如果連字串
 * 一起剝掉，守衛會漏掉真正寫在字串裡的規則，而如果不剝註解，一段解釋規則的
 * 中文註解會被誤判成違規。兩者都會讓守衛失去意義，方向相反而已。
 */
export function stripComments(source) {
  const parsed = ts.createSourceFile(
    'architecture-comments.ts',
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );
  const ranges = new Map();
  const collect = (comments) => {
    for (const range of comments ?? []) {
      ranges.set(`${range.pos}:${range.end}`, range);
    }
  };
  const visit = (node) => {
    collect(ts.getLeadingCommentRanges(source, node.pos));
    collect(ts.getTrailingCommentRanges(source, node.end));
    ts.forEachChild(node, visit);
  };
  visit(parsed);
  let output = '';
  let cursor = 0;
  for (const range of [...ranges.values()].sort((a, b) => a.pos - b.pos)) {
    if (range.end <= cursor) continue;
    if (range.pos > cursor) output += source.slice(cursor, range.pos);
    cursor = range.end;
  }
  return output + source.slice(cursor);
}

/**
 * 靜態與動態匯入的模組指定字串。
 *
 * 只讀 compiler AST 的字面 module specifier，不求值 source。註解、字串與 regex
 * decoy 不會產生匯入；compact 語法、type import 與 dynamic import options 保留。
 * 非字面動態載入仍交由 opaqueDynamicImports 依既有契約 fail closed。
 */
function literalModuleSpecifier(node) {
  let value = node;
  while (value !== undefined && ts.isParenthesizedExpression(value)) {
    value = value.expression;
  }
  return value !== undefined && ts.isStringLiteralLike(value)
    ? value.text
    : undefined;
}

export function importSpecifiers(source) {
  const parsed = ts.createSourceFile(
    'architecture-imports.ts',
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );
  const found = [];
  const addLiteral = (node) => {
    const specifier = literalModuleSpecifier(node);
    if (specifier !== undefined) found.push(specifier);
  };
  const visit = (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      addLiteral(node.moduleSpecifier);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      addLiteral(node.arguments[0]);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      addLiteral(node.moduleReference.expression);
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument)
    ) {
      addLiteral(node.argument.literal);
    }
    ts.forEachChild(node, visit);
  };
  visit(parsed);
  return found;
}

/**
 * Walk a browser ESM graph whose sources are keyed by repository-relative,
 * POSIX-style paths. Only literal relative imports discovered by
 * `importSpecifiers` create edges, so comments and decoy strings cannot make a
 * module appear reachable.
 */
export function reachableRelativeModules(entry, sources) {
  const seen = new Set();
  const queue = [entry];
  while (queue.length > 0) {
    const current = queue.pop();
    if (current === undefined || seen.has(current)) continue;
    const source = sources.get(current);
    if (source === undefined) continue;
    seen.add(current);
    for (const specifier of importSpecifiers(source)) {
      if (!specifier.startsWith('.')) continue;
      const base = current.slice(0, current.lastIndexOf('/') + 1);
      const parts = `${base}${specifier}`.split('/');
      const normalized = [];
      for (const part of parts) {
        if (part === '' || part === '.') continue;
        if (part === '..') normalized.pop();
        else normalized.push(part);
      }
      const target = normalized.join('/');
      if (sources.has(target)) queue.push(target);
    }
  }
  return seen;
}

/**
 * 走訪**看不透**的模組載入。
 *
 * `importSpecifiers` 是靜態比對，只認得字面值。這在 2026-08-06 的對抗測試裡被
 * 證實可繞過：在 `main.ts` 加一行
 *
 *     const target = './appointments/appointment.application-service.js';
 *     await import(target);
 *
 * 之後 `check:architecture` 依然全綠，而該檔案仍列在 `unrouted-inventory.json`
 * 裡宣稱「未接線」——實測 `probe()` 確實把它載進來並取得三個匯出。整個專案
 * 「被決策擋住的能力到不了」的論述就靠這道走訪，所以這是可達性分析的地基問題，
 * 不是風格問題。
 *
 * 六個確認可繞過的向量：計算後的指定字串、帶插值的樣板字串、字串相接、
 * `createRequire`、把 `import` 包成別名函式，以及無插值樣板字串（後者現在已由
 * `importSpecifiers` 正常解析）。
 *
 * 修法不是去求值任意運算式——那等於實作一個直譯器，而且永遠追不完。改成**遇到
 * 看不透的載入就失敗**：可達性分析不可靠的當下就停下來，由作者改成字面值。
 * 這是 fail-closed，不是 best-effort。
 */
export function opaqueDynamicImports(source) {
  const sourceFile = ts.createSourceFile(
    'opaque-import-check.ts',
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );
  const found = [];
  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      const specifier = node.arguments[0];
      if (literalModuleSpecifier(specifier) === undefined) {
        found.push(
          `import(${specifier?.getText(sourceFile).slice(0, 48) ?? ''}`
        );
      }
    }
    if (ts.isIdentifier(node) && node.text === 'createRequire')
      found.push('createRequire(...)');
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return [...new Set(found)];
}

/** 相對路徑（`.` 或 `/` 開頭）以外的都是裸名。 */
export function isBareSpecifier(specifier) {
  return !(specifier.startsWith('.') || specifier.startsWith('/'));
}

/**
 * 找出某一層裡不被允許的裸名匯入。
 *
 * `files` 是 `{ path, source }` 陣列，由呼叫端負責讀檔。回傳的每一筆都帶著
 * 該層的 `why`，因為守衛擋下來的當下，人最需要知道的是「為什麼這一層不能這樣
 * 匯入」而不是「哪一行違規」。
 */
export function layerViolations(layer, files) {
  const allowed = new Set(layer.allowedBare ?? []);
  const violations = [];
  for (const { path, source } of files) {
    for (const specifier of importSpecifiers(source)) {
      if (!isBareSpecifier(specifier)) continue;
      if (allowed.has(specifier)) continue;
      violations.push({
        path,
        specifier,
        detail: `${path} 匯入了 '${specifier}'。${layer.why}`
      });
    }
  }
  return violations;
}

/**
 * Ensure browser-shared source modules cannot reach a server-only source module.
 * The server-only entry itself may still import ordinary pure domain modules.
 */
export function serverOnlyBoundaryViolations(
  files,
  { serverOnlySuffix = '.node.ts', testSuffix = '.test.ts' } = {}
) {
  const sources = new Map(files.map(({ path, source }) => [path, source]));
  const availablePaths = new Set(sources.keys());
  const violations = [];

  function resolveSourcePath(current, specifier) {
    if (!specifier.startsWith('.')) return undefined;
    const joined = posix.normalize(
      posix.join(posix.dirname(current), specifier)
    );
    const candidates = [joined];
    if (joined.endsWith('.js'))
      candidates.push(`${joined.slice(0, -'.js'.length)}.ts`);
    else if (!/\.[^/]+$/.test(joined)) candidates.push(`${joined}.ts`);
    candidates.push(posix.join(joined, 'index.ts'));
    return candidates.find((candidate) => availablePaths.has(candidate));
  }

  for (const [entryPath] of sources) {
    if (
      !entryPath.endsWith('.ts') ||
      entryPath.endsWith(serverOnlySuffix) ||
      entryPath.endsWith(testSuffix)
    )
      continue;

    for (const occurrence of opaqueDynamicImports(
      sources.get(entryPath) ?? ''
    )) {
      violations.push({
        path: entryPath,
        chain: [entryPath],
        detail: `${entryPath} contains an unresolved module load (${occurrence}); the server-only boundary cannot verify it.`
      });
    }

    const pending = [{ path: entryPath, chain: [entryPath] }];
    const visited = new Set([entryPath]);
    while (pending.length > 0) {
      const current = pending.pop();
      if (current === undefined) continue;
      const source = sources.get(current.path);
      if (source === undefined) continue;

      for (const specifier of importSpecifiers(source)) {
        const target = resolveSourcePath(current.path, specifier);
        if (target === undefined) continue;
        const chain = [...current.chain, target];
        if (target.endsWith(serverOnlySuffix)) {
          violations.push({
            path: entryPath,
            target,
            chain,
            detail: `${entryPath} reaches server-only module ${target} through ${chain.join(' -> ')}.`
          });
          continue;
        }
        if (visited.has(target)) continue;
        visited.add(target);
        pending.push({ path: target, chain });
      }
    }
  }

  return violations;
}

/**
 * 找出瀏覽器端自己重寫 domain 規則的痕跡。
 *
 * 比對前先剝註解：一段引用規則來解釋「為什麼要走 domain」的註解，不應該被判成
 * 違規；而真正寫在程式碼字串裡的規則必須被抓到。
 */
export function forbiddenBrowserPatterns(source, rules) {
  const stripped = stripComments(source);
  return rules
    .filter(({ pattern }) => pattern.test(stripped))
    .map(({ detail }) => detail);
}

const PATIENT_IDENTITY = 'packages/domain/src/patient-identity.ts';
const PATIENT_IDENTITY_DETAIL =
  '那條規則在 packages/domain 的 patient-identity，瀏覽器只能從 vendor/domain ' +
  '匯入——否則頁面與 API 會有兩份互相漂移的定義。';

/**
 * domain 擁有、瀏覽器不得重寫的規則。
 *
 * `owner`／`constant` 指向 domain 原始碼裡的那一個常數，`pattern` 必須仍然比對得到
 * 它（見 `staleDomainRules`）。2026-09-22 停收證件後，舊的身分證／護照比對在 domain
 * 已沒有對應的規則，守衛一路綠燈卻什麼都沒守住；這個欄位就是為了不再發生。
 */
export const DOMAIN_RULES_FORBIDDEN_IN_BROWSER = Object.freeze([
  {
    owner: 'packages/domain/src/schedule.ts',
    constant: 'TAIPEI_TIME_ZONE',
    pattern: /['"`]Asia\/Taipei['"`]/,
    detail:
      "寫死 'Asia/Taipei'。時區常數屬於 domain（TAIPEI_TIME_ZONE），" +
      '格式化一律走 modules/taipei-time.js 或匯入該常數，否則同一個時間會在不同畫面長得不一樣。'
  },
  {
    owner: PATIENT_IDENTITY,
    constant: 'DOMESTIC_MOBILE_DIGITS',
    pattern: /09(?:\\{1,2}d|\[0-9\])\{8\}/,
    detail: `重寫了本國手機的格式。${PATIENT_IDENTITY_DETAIL}`
  },
  {
    owner: PATIENT_IDENTITY,
    constant: 'DOMESTIC_PHONE_CHARACTERS',
    // 字元類別要含空格、`\s` 或字面連字號才算：只收數字的 `[0-9]{10,20}` 不是。
    pattern: /\[(?=-|[^\]]*(?: |\\{1,2}s|\\{1,2}-|-\]))[\\ds0-9 -]+\]\{10,20\}/,
    detail: `重寫了本國電話可用的字元。${PATIENT_IDENTITY_DETAIL}`
  },
  {
    // 要有 `+` 或 `(` 才算：只收數字的 `[0-9]{8,20}` 是線路格式，不是這條規則。
    owner: PATIENT_IDENTITY,
    constant: 'PHONE_PATTERN',
    pattern: /\[(?=[^\]]*[+(])[\\ds0-9+() -]+\]\{8,20\}/,
    detail: `重寫了電話的格式。${PATIENT_IDENTITY_DETAIL}`
  },
  {
    owner: PATIENT_IDENTITY,
    constant: 'NAME_PATTERN',
    pattern: /\^\.\{1,30\}\$/,
    detail: `重寫了姓名的長度規則。${PATIENT_IDENTITY_DETAIL}`
  },
  {
    owner: PATIENT_IDENTITY,
    constant: 'MONTH_DAY_PATTERN',
    pattern:
      // 兩位數可寫成 `\d{2}` 或 `\d\d`，外面可包 `(`、`(?:`、`(?<名>`。
      /--\(?(?:\?(?::|<\w+>))?(?:\\{1,2}d|\[0-9\])(?:\{2\}|\\{1,2}d|\[0-9\])\)?-\(?(?:\?(?::|<\w+>))?(?:\\{1,2}d|\[0-9\])(?:\{2\}|\\{1,2}d|\[0-9\])\)?/,
    detail: `重寫了月日生日的格式，請用 isPatientBirthMonthDay。${PATIENT_IDENTITY_DETAIL}`
  }
]);

/** 檔案最外層 `const name = …` 的初始值原文；找不到回 undefined。 */
function topLevelConstantText(source, name) {
  const parsed = ts.createSourceFile(
    'architecture-constant.ts',
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );
  for (const statement of parsed.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const { name: declared, initializer } of statement.declarationList
      .declarations)
      if (ts.isIdentifier(declared) && declared.text === name)
        return initializer?.getText(parsed);
  }
  return undefined;
}

/**
 * 找出已經對不上 domain 的守衛規則。
 *
 * domain 的規則改名、搬走或換寫法之後，上面的比對不會報錯，只會再也比不到東西。
 * 因此每條規則都要能比對到它自己宣稱的那個常數，比不到就讓 gate 紅燈。
 */
export function staleDomainRules(rules, domainSources) {
  return rules
    .filter(({ owner, constant, pattern }) => {
      const text = topLevelConstantText(
        domainSources.get(owner) ?? '',
        constant
      );
      return text === undefined || !pattern.test(text);
    })
    .map(
      ({ owner, constant }) =>
        `守衛對不上 ${owner} 的 ${constant}（改名、搬走或換了寫法），這條規則已經守不到東西。` +
        '請同步更新 scripts/architecture-rules.mjs 的 DOMAIN_RULES_FORBIDDEN_IN_BROWSER。'
    );
}

/**
 * 可以自己開 Firestore 的檔案。API、worker 與腳本各有一個共用函式，都讀
 * FIRESTORE_DATABASE_ID；`recovery-clone-verify.mjs` 只讀命令列指定的還原複本，
 * 刻意不看這個設定。
 */
export const FIRESTORE_OPENERS = Object.freeze([
  'apps/api/src/platform/runtime/firebase-admin-app.ts',
  'apps/worker/src/firestore-database.ts',
  'scripts/firestore-database.mjs',
  'scripts/recovery-clone-verify.mjs'
]);

/** 開資料庫的函式，和指明資料庫時至少要給幾個參數。 */
const OPENING_NAMES = new Map([
  ['getFirestore', 2],
  ['initializeFirestore', 3]
]);
/** 自己建 client 的類別。 */
const CLIENT_CLASS = /(?:^|\.|\[['"`])Firestore(?:Client)?(?:['"`]\])?$/;
/** 改名以後，用到的地方就看不出是在開資料庫。 */
const hidesOpening = (name) =>
  name !== undefined && (OPENING_NAMES.has(name) || CLIENT_CLASS.test(name));
/** 整包匯入就能開資料庫的模組，含底層套件的子路徑；`import type` 不算。 */
const isOpeningModule = (name) =>
  name === 'firebase-admin' || /^@google-cloud\/firestore(?:\/|$)/.test(name);

/**
 * 這份原始碼裡每一處開 Firestore 的寫法，以及它有沒有指明資料庫。
 *
 * 不涵蓋（要靠審查）：算出來的屬性名稱（`sdk['get' + 'Firestore']`）、用 fetch 直接打
 * REST、先存成別的名字再用（`const Db = sdk.Firestore`、`export const Db = Firestore`、
 * 把 createRequire 改名）、從 firebase-admin 指名轉匯出、類別名稱外面多一層括號。
 */
function firestoreOpenings(source) {
  // 只省時間：下面認得的每一種寫法都含有其中一個字。
  if (!/Firestore|firebase-admin|@google-cloud\/firestore/.test(source))
    return [];
  const parsed = ts.createSourceFile(
    'architecture-firestore.ts',
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );
  const found = [];
  const add = (node, namesDatabase) =>
    found.push({
      line:
        parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
      namesDatabase
    });
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) {
      if (
        !node.importClause?.isTypeOnly &&
        isOpeningModule(literalModuleSpecifier(node.moduleSpecifier))
      )
        add(node, false);
      // 只匯入名字還沒有開；用到的地方會各自算到。改名匯入會讓用的地方看不出來。
      for (const element of node.importClause?.namedBindings?.elements ?? [])
        if (
          !node.importClause.isTypeOnly &&
          !element.isTypeOnly &&
          hidesOpening(element.propertyName?.text)
        )
          add(element, false);
      return;
    }
    // 整包轉匯出，或改名轉匯出：匯入那一份的地方看不出來。
    if (ts.isExportDeclaration(node) && !node.isTypeOnly) {
      const from =
        node.moduleSpecifier && literalModuleSpecifier(node.moduleSpecifier);
      if (
        node.exportClause?.elements === undefined &&
        (isOpeningModule(from) || from === 'firebase-admin/firestore')
      )
        add(node, false);
      for (const element of node.exportClause?.elements ?? [])
        if (
          !element.isTypeOnly &&
          CLIENT_CLASS.test(element.propertyName?.text ?? '')
        )
          add(element, false);
    }
    // import(…)、require(…) 與 import x = require(…)
    const loaded = ts.isExternalModuleReference(node)
      ? node.expression
      : ts.isCallExpression(node) &&
          (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(node.expression) &&
              node.expression.text === 'require'))
        ? node.arguments[0]
        : undefined;
    if (loaded !== undefined && isOpeningModule(literalModuleSpecifier(loaded)))
      add(node, false);
    if (
      (ts.isIdentifier(node) ||
        (ts.isStringLiteralLike(node) &&
          ts.isElementAccessExpression(node.parent))) &&
      OPENING_NAMES.has(node.text) &&
      !ts.isBindingElement(node.parent)
    )
      add(
        node,
        ts.isCallExpression(node.parent) &&
          node.parent.expression === node &&
          node.parent.arguments.length >= OPENING_NAMES.get(node.text)
      );
    // 改名解構：const { getFirestore: open } = …
    if (ts.isBindingElement(node) && hidesOpening(node.propertyName?.text))
      add(node, false);
    if (
      (ts.isNewExpression(node) ||
        // class X extends Firestore
        (ts.isExpressionWithTypeArguments(node) &&
          node.parent.token === ts.SyntaxKind.ExtendsKeyword &&
          ts.isClassLike(node.parent.parent))) &&
      CLIENT_CLASS.test(node.expression.getText(parsed))
    )
      add(node, false);
    ts.forEachChild(node, visit);
  };
  visit(parsed);
  return found;
}

/**
 * 繞過 FIRESTORE_DATABASE_ID 的地方。
 *
 * 還原後只要漏掉一處，那一處就會繼續寫舊的資料庫，等於同時寫兩個。`files` 是
 * `{ path, source }`；允許的檔案也要每次都指明資料庫，而且必須真的還在開，否則
 * 這份清單守不到東西。
 */
export function firestoreBypasses(files, openers = FIRESTORE_OPENERS) {
  const violations = [];
  const live = new Set();
  for (const { path, source } of files) {
    const allowed = openers.includes(path);
    for (const { line, namesDatabase } of firestoreOpenings(source)) {
      if (allowed && namesDatabase) live.add(path);
      else
        violations.push(
          allowed
            ? `${path}:${line} 開 Firestore 沒有指明資料庫，會默默用 (default)。`
            : `${path}:${line} 自己開 Firestore，還原後改 FIRESTORE_DATABASE_ID 時這裡會留在舊的資料庫。` +
                '請改用共用的 openFirestore()（API：platform/runtime/firebase-admin-app.ts，' +
                'worker：firestore-database.ts，腳本：scripts/firestore-database.mjs）。'
        );
    }
  }
  for (const path of openers)
    if (!live.has(path))
      violations.push(
        `${path} 已經不開 Firestore（改名、搬走或換了寫法），請同步更新 FIRESTORE_OPENERS。`
      );
  return violations;
}
