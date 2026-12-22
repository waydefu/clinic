import ts from 'typescript';

// Firestore collection 母體檢查：apps/api/src 與 apps/worker/src 讀寫的每個
// collection，都要在 collection-registry.json 登記，二選一：
//   - codecs：讀進來時用哪個 schema 或判斷函式檢查，寫成「檔案#匯出名稱」
//   - exception：沒有這種 schema 的理由（例如只寫不讀）
// 名稱由 TypeScript 的型別推得：字串、常數、`as const` 物件、跨檔匯入、三元運算；
// 參數型別是 string 時，追同一個檔案裡每一個呼叫點。推不出來算失敗，不略過。
// 登記了卻沒人用、codec 不在登記的位置、任一個 app 掃到 0 個呼叫，也都算失敗。
// `note` 只給人看，檢查不讀。
//
// Limit: 只證明「有登記」和「codec 還在」，不證明每一個讀取點都真的呼叫了它；
// 只寫不讀的例外之後多了讀取，這裡也看不到。型別斷言（`x as 'slots'`）說謊、
// 把 Firestore 換個變數名再用 .doc('a/b') 直接指路徑，也擋不住。這些靠審查。

const ROOTS = ['apps/api/src/', 'apps/worker/src/'];
const REGISTRY = 'scripts/population-checks/collection-registry.json';
const METHODS = new Set(['collection', 'collectionGroup']);

/** 只含記憶體裡這些檔案的程式；套件匯入解析不到就是 any，會落到「推不出來」。 */
function createProgram(files) {
  const sources = new Map(files.map((file) => [`/${file.path}`, file.content]));
  const program = ts.createProgram({
    rootNames: [...sources.keys()].filter((path) => path.endsWith('.ts')),
    options: {
      noLib: true,
      strict: true,
      types: [],
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler
    },
    host: {
      fileExists: (path) => sources.has(path),
      readFile: (path) => sources.get(path),
      getSourceFile: (path, target) =>
        sources.has(path)
          ? ts.createSourceFile(path, sources.get(path), target, true)
          : undefined,
      getDefaultLibFileName: () => '/lib.d.ts',
      getCurrentDirectory: () => '/',
      getCanonicalFileName: (path) => path,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => '\n',
      writeFile: () => {}
    }
  });
  return { program, checker: program.getTypeChecker() };
}

function walk(node, visitor) {
  ts.forEachChild(node, (child) => {
    visitor(child);
    walk(child, visitor);
  });
}

/** 有名字、而且每次使用都是直接呼叫的函式 → 它的所有呼叫；否則 undefined。 */
function callsOf(fn) {
  const name = ts.isFunctionDeclaration(fn)
    ? fn.name
    : ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name)
      ? fn.parent.name
      : undefined;
  if (name === undefined) return undefined;
  const statement = ts.isFunctionDeclaration(fn) ? fn : fn.parent.parent.parent;
  // 匯出的函式可能在別的檔案被呼叫，這裡看不全。
  if (
    ts.canHaveModifiers(statement) &&
    ts
      .getModifiers(statement)
      ?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
  )
    return undefined;
  const calls = [];
  let opaque = false;
  walk(fn.getSourceFile(), (node) => {
    if (!ts.isIdentifier(node) || node.text !== name.text || node === name)
      return;
    const { parent } = node;
    if (ts.isPropertyAccessExpression(parent) && parent.name === node) return;
    if (ts.isCallExpression(parent) && parent.expression === node)
      calls.push(parent);
    else opaque = true;
  });
  return opaque ? undefined : calls;
}

const isAssignedIn = (fn, name) => {
  let assigned = false;
  walk(fn, (node) => {
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
      ts.isIdentifier(node.left) &&
      node.left.text === name
    )
      assigned = true;
  });
  return assigned;
};

/** 運算式可能的所有字串值；有任何一個推不出來就回 undefined。 */
function namesOf(node, checker, seen = new Set()) {
  if (node === undefined) return undefined;
  const type = checker.getTypeAtLocation(node);
  const parts = type.isUnion() ? type.types : [type];
  if (parts.every((part) => part.isStringLiteral()))
    return parts.map((part) => part.value);

  const parameter = ts.isIdentifier(node)
    ? checker.getSymbolAtLocation(node)?.valueDeclaration
    : undefined;
  if (
    parameter === undefined ||
    !ts.isParameter(parameter) ||
    parameter.dotDotDotToken !== undefined ||
    parameter.initializer !== undefined
  )
    return undefined;
  if (seen.has(parameter)) return []; // 遞迴呼叫自己，不會帶來新的名稱
  seen.add(parameter);
  const fn = parameter.parent;
  if (isAssignedIn(fn, node.text)) return undefined;
  const index = fn.parameters.indexOf(parameter);
  const values = callsOf(fn)?.map((call) =>
    call.arguments.slice(0, index + 1).some(ts.isSpreadElement)
      ? undefined
      : namesOf(call.arguments[index], checker, seen)
  );
  return values === undefined || values.includes(undefined)
    ? undefined
    : values.flat();
}

/** 字串或樣板字串裡寫死的部分有沒有斜線（`run_${…}` 的運算式不看）。 */
function hasSlash(node) {
  if (node === undefined) return false;
  if (ts.isStringLiteralLike(node)) return node.text.includes('/');
  return (
    ts.isTemplateExpression(node) &&
    [node.head, ...node.templateSpans.map((span) => span.literal)].some(
      (part) => part.text.includes('/')
    )
  );
}

/** 這個節點如果碰到 collection，回傳它的名稱；推不出來時 names 是 undefined。 */
function accessOf(node, checker) {
  if (ts.isPropertyAccessExpression(node)) {
    const { text } = node.name;
    const call =
      ts.isCallExpression(node.parent) && node.parent.expression === node
        ? node.parent
        : undefined;
    // 不是當場呼叫（取出方法、bind），之後用在哪裡看不到。
    if (METHODS.has(text))
      return { names: call && namesOf(call.arguments[0], checker) };
    if (text === 'listCollections') return {};
    // db.doc(…)、x.doc('a/b') 不經 .collection() 就指到文件。
    if (
      text === 'doc' &&
      call !== undefined &&
      (hasSlash(call.arguments[0]) ||
        /(?:^|\.)(?:db|firestore)$/i.test(node.expression.getText()))
    )
      return {};
    return undefined;
  }
  // db['collection'](…) 與 const { collection } = db
  if (ts.isElementAccessExpression(node))
    return ts.isStringLiteralLike(node.argumentExpression) &&
      METHODS.has(node.argumentExpression.text)
      ? {}
      : undefined;
  return ts.isBindingElement(node) &&
    ts.isObjectBindingPattern(node.parent) &&
    METHODS.has((node.propertyName ?? node.name).getText())
    ? {}
    : undefined;
}

/** 登記的「檔案#名稱」是不是那個檔案真的匯出的值（只有型別不算）。 */
function isExported(codec, { program, checker }) {
  const [path, name, ...rest] = String(codec).split('#');
  const file = program.getSourceFile(`/${path}`);
  const module = file && checker.getSymbolAtLocation(file);
  if (!module || !name || rest.length > 0) return false;
  const found = checker
    .getExportsOfModule(module)
    .find((symbol) => symbol.name === name);
  if (found === undefined) return false;
  const target =
    found.flags & ts.SymbolFlags.Alias
      ? checker.getAliasedSymbol(found)
      : found;
  return (target.flags & ts.SymbolFlags.Value) !== 0;
}

function inspectEntry(name, entry, context) {
  const violations = [];
  const add = (rule, fix) =>
    violations.push({ at: REGISTRY, rule, fix: `${name}：${fix}` });
  const codecs = entry?.codecs;
  const hasCodecs = Array.isArray(codecs) && codecs.length > 0;
  if (entry?.exception !== undefined) {
    if (typeof entry.exception !== 'string' || !entry.exception.trim())
      add('missing-reason', '例外沒有寫理由。');
    if (codecs !== undefined)
      add(
        'collection-codec-missing',
        '不能同時寫 codecs 和 exception；補充說明請寫在 note。'
      );
    return violations;
  }
  if (!hasCodecs)
    add(
      'collection-codec-missing',
      '沒有寫 codecs；請列出讀進來時用的 schema（檔案#匯出名稱），真的沒有就寫 exception 和理由。'
    );
  else
    for (const codec of codecs)
      if (!isExported(codec, context))
        add(
          'collection-codec-missing',
          `${codec} 不存在或沒有匯出；schema 改名或搬家了就更新登記，格式是「檔案#匯出名稱」。`
        );
  return violations;
}

/**
 * @param {{ files: {path: string, content: string}[],
 *   registry: Record<string, {codecs?: string[], exception?: string,
 *     note?: string}> }} input `files` 要包含兩個 app 與 codec 所在的套件原始碼。
 */
export function checkCollections({ files, registry }) {
  const context = createProgram(files);
  const violations = [];
  const firstUse = new Map();

  for (const root of ROOTS) {
    let accesses = 0;
    for (const { path } of files) {
      if (!path.startsWith(root) || !path.endsWith('.ts')) continue;
      const sourceFile = context.program.getSourceFile(`/${path}`);
      walk(sourceFile, (node) => {
        const access = accessOf(node, context.checker);
        if (access === undefined) return;
        accesses += 1;
        const position = ts.isPropertyAccessExpression(node) ? node.name : node;
        const { line } = sourceFile.getLineAndCharacterOfPosition(
          position.getStart(sourceFile)
        );
        const at = `${path}:${line + 1}`;
        if (access.names === undefined || access.names.length === 0)
          violations.push({
            at,
            rule: 'collection-unresolved',
            fix: '看不出是哪個 collection；請直接呼叫 .collection(…)，名稱用字串、常數或 as const 物件的欄位（經參數傳入時，參數型別寫成那幾個字串）。'
          });
        else
          for (const name of access.names)
            if (!firstUse.has(name)) firstUse.set(name, at);
      });
    }
    if (accesses === 0)
      violations.push({
        at: root.slice(0, -1),
        rule: 'empty-scan',
        fix: '沒有掃到任何 .collection() 呼叫；掃描路徑或辨識方式壞了。'
      });
  }

  for (const [name, at] of firstUse)
    if (!Object.hasOwn(registry, name))
      violations.push({
        at,
        rule: 'collection-unregistered',
        fix: `collection「${name}」沒有登記；請在 ${REGISTRY} 寫上讀進來時用的 schema，或寫明例外理由。`
      });
  let exceptions = 0;
  for (const [name, entry] of Object.entries(registry)) {
    if (entry?.exception !== undefined) exceptions += 1;
    if (!firstUse.has(name))
      violations.push({
        at: REGISTRY,
        rule: 'collection-stale-entry',
        fix: `${name}：兩個 app 都沒有再用這個 collection；請刪除這筆登記。`
      });
    violations.push(...inspectEntry(name, entry, context));
  }

  return { collections: firstUse.size, exceptions, violations };
}
