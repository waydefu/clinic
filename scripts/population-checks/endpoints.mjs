import ts from 'typescript';

import { importSpecifiers } from '../architecture-rules.mjs';

// 端點母體檢查：每個 Nest 處理器都要把輸入與輸出接到 contracts。
//   - 每一個 return 都要是 admitResponse(<contracts schema>, …)，或由它賦值的變數，
//     或同類別的 this.<方法>()（該方法的每個 return 同樣合格）
//   - @Body()／@Query()：參數只能出現在 contracts schema 的 .parse／.safeParse 裡
//   - @Param()：參數只能出現在 pathParam(<contracts schema>, …) 裡
//   - @Req() 只能讀 REQUEST_FIELDS 列的欄位，@Res() 只能單獨呼叫 header()
//   - controller 從 main.ts 走得到，或列在 apps/api/unrouted-inventory.json
// 看不懂的寫法（不認得的方法裝飾器、繼承、解構輸入）算失敗，不當作合格。
// 例外列在 endpoint-exceptions.json（要寫理由），沒用到的例外也算失敗。
//
// Limit: 只看 controller 檔案的語法。把整個 request／reply 交給別的函式之後、
// 執行期動態註冊的路由、@Headers() 與 request.headers 的值，這裡看不到，靠審查。
// worker 的 HTTP 路由（calendar-pilot-main.ts）是 node:http 的 if 鏈，沒有
// 裝飾器，不在範圍內；它的回應集中經 sendValidated(schema)。

const HTTP_DECORATORS = new Set(
  'Get Post Put Patch Delete All Head Options Search Sse'.split(' ')
);
// 掛在處理器上、但不會讓方法變成端點的裝飾器。
// `?ReadableDuringMaintenance`、`?SignOutDuringMaintenance` 是專案自己的裝飾器
// （不是從 @nestjs/common 匯入，所以帶 `?`）：只標記「暫停預約頁時員工仍可讀」與
// 「仍可登出」，不改變路由。
const NEUTRAL_DECORATORS = new Set([
  ...'HttpCode Header UseGuards UseInterceptors UseFilters'.split(' '),
  '?ReadableDuringMaintenance',
  '?SignOutDuringMaintenance'
]);
const INPUT_RULES = { Body: 'body', Query: 'query', Param: 'param' };
// 沒有輸入資料、不需要 schema 的參數裝飾器；其他沒有規則的一律算不認得。
const NEUTRAL_PARAMETERS = new Set(['Headers']);
const REQUEST_FIELDS = new Set([
  'authentication',
  'calendarPilotAuthentication',
  'headers'
]);
const CONTRACTS = /^@beauessence\/contracts$/;
const NEST = /^@nestjs\/common$/;
const HELPERS = /\/(?:response-contract|path-param)\.js$/;
const ENTRY = 'apps/api/src/main.ts';

/** 匯入的本地名稱 → 原名（別名還原）；命名空間匯入記在 namespaces。 */
function importsFrom(sourceFile, matches) {
  const names = new Map();
  const namespaces = new Set();
  for (const statement of sourceFile.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !matches.test(statement.moduleSpecifier.text)
    )
      continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings) continue;
    if (ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
    else
      for (const element of bindings.elements)
        names.set(
          element.name.text,
          (element.propertyName ?? element.name).text
        );
  }
  return { names, namespaces };
}

function decoratorsOf(node, nest) {
  return (ts.canHaveDecorators(node) ? (ts.getDecorators(node) ?? []) : []).map(
    ({ expression }) => {
      const callee = ts.isCallExpression(expression)
        ? expression.expression
        : expression;
      if (ts.isIdentifier(callee))
        return nest.names.get(callee.text) ?? `?${callee.text}`;
      if (
        ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        nest.namespaces.has(callee.expression.text)
      )
        return callee.name.text;
      return `?${callee.getText()}`;
    }
  );
}

/** 最左邊的識別字：A.strict().parse → A。 */
function rootIdentifier(node) {
  let current = node;
  while (ts.isPropertyAccessExpression(current) || ts.isCallExpression(current))
    current = current.expression;
  return ts.isIdentifier(current) ? current.text : undefined;
}

const isContracts = (node, contracts) => {
  const root = node && rootIdentifier(node);
  return (
    root !== undefined &&
    (contracts.names.has(root) || contracts.namespaces.has(root))
  );
};

/** 呼叫的是從 platform/contracts 匯入的輔助函式，不是同名的別的函式。 */
const isCallTo = (node, name, helpers) =>
  ts.isCallExpression(node) &&
  ts.isIdentifier(node.expression) &&
  helpers.names.get(node.expression.text) === name;

function walk(node, visitor) {
  const visit = (child) => {
    if (visitor(child) !== false) ts.forEachChild(child, visit);
  };
  ts.forEachChild(node, visit);
}

function thisMethod(call, byName) {
  return ts.isCallExpression(call) &&
    ts.isPropertyAccessExpression(call.expression) &&
    call.expression.expression.kind === ts.SyntaxKind.ThisKeyword
    ? byName.get(call.expression.name.text)
    : undefined;
}

/** 這個運算式的值是否一定經過 admitResponse（或是 undefined）。 */
function isAdmitted(node, context, seen) {
  if (
    ts.isAwaitExpression(node) ||
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node)
  )
    return isAdmitted(node.expression, context, seen);
  if (ts.isConditionalExpression(node))
    return (
      isAdmitted(node.whenTrue, context, seen) &&
      isAdmitted(node.whenFalse, context, seen)
    );
  if (isCallTo(node, 'admitResponse', context.helpers))
    return isContracts(node.arguments[0], context.contracts);
  const target = thisMethod(node, context.byName);
  if (target)
    // 每個分支各用一份 seen，同一個輔助方法才能用兩次。
    return rawReturns(target, context, new Set(seen)).length === 0;
  if (!ts.isIdentifier(node)) return false;
  if (node.text === 'undefined') return true;
  // 變數：同一個方法裡每一次賦值都要合格，而且至少有一次。參數、catch、
  // for…of、解構與 ??= 這類來源追不到，一律不算。
  const isName = (other) => ts.isIdentifier(other) && other.text === node.text;
  const values = [];
  let opaque = context.method.parameters.some((parameter) =>
    mentions(parameter.name, node.text)
  );
  walk(context.method.body, (child) => {
    if (ts.isVariableDeclaration(child)) {
      if (!mentions(child.name, node.text)) return;
      const plain =
        isName(child.name) &&
        ts.isVariableDeclarationList(child.parent) &&
        ts.isVariableStatement(child.parent.parent);
      if (!plain) opaque = true;
      else if (child.initializer) values.push(child.initializer);
    } else if (ts.isForOfStatement(child) || ts.isForInStatement(child)) {
      if (isName(child.initializer)) opaque = true;
    } else if (
      ts.isBinaryExpression(child) &&
      child.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      child.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    ) {
      if (
        isName(child.left) &&
        child.operatorToken.kind === ts.SyntaxKind.EqualsToken
      )
        values.push(child.right);
      else if (
        !ts.isPropertyAccessExpression(child.left) &&
        mentions(child.left, node.text)
      )
        opaque = true;
    }
  });
  return (
    !opaque &&
    values.length > 0 &&
    values.every(
      (value) => !ts.isIdentifier(value) && isAdmitted(value, context, seen)
    )
  );
}

/** 方法裡沒有經過 admitResponse 的 return。 */
function rawReturns(method, context, seen = new Set()) {
  if (seen.has(method) || !method.body) return [method];
  seen.add(method);
  const raw = [];
  walk(method.body, (child) => {
    if (ts.isFunctionLike(child)) return false; // 內層函式的 return 不算
    if (
      ts.isReturnStatement(child) &&
      child.expression &&
      !isAdmitted(child.expression, { ...context, method }, new Set(seen))
    )
      raw.push(child);
    return true;
  });
  return raw;
}

function mentions(node, name) {
  let hit = ts.isIdentifier(node) && node.text === name;
  walk(node, (child) => {
    if (ts.isIdentifier(child) && child.text === name) hit = true;
  });
  return hit;
}

/** 參數在方法裡被使用的位置；`a.name`、`{ name: … }` 的屬性名不算使用。 */
function usesOf(method, name) {
  const uses = [];
  if (method.body)
    walk(method.body, (child) => {
      if (!ts.isIdentifier(child) || child.text !== name) return;
      const { parent } = child;
      if (ts.isPropertyAccessExpression(parent) && parent.name === child)
        return;
      if (ts.isPropertyAssignment(parent) && parent.name === child) return;
      uses.push(child);
    });
  return uses;
}

// 原始值可以在 schema 的引數裡挑選或組裝（`json ? body : undefined`、
// `{ ...query, id }`），但不能先交給別的函式。
const isAssembly = (node) =>
  ts.isConditionalExpression(node) ||
  ts.isParenthesizedExpression(node) ||
  ts.isAsExpression(node) ||
  ts.isObjectLiteralExpression(node) ||
  ts.isPropertyAssignment(node) ||
  ts.isShorthandPropertyAssignment(node) ||
  ts.isSpreadAssignment(node) ||
  ts.isPropertyAccessExpression(node);

function validatedUse(use, kind, { contracts, helpers }) {
  let argument = use;
  while (isAssembly(argument.parent)) argument = argument.parent;
  const call = argument.parent;
  if (!ts.isCallExpression(call)) return false;
  if (kind === 'Param')
    return (
      isCallTo(call, 'pathParam', helpers) &&
      call.arguments[1] === argument &&
      isContracts(call.arguments[0], contracts)
    );
  return (
    call.arguments[0] === argument &&
    ts.isPropertyAccessExpression(call.expression) &&
    ['parse', 'safeParse'].includes(call.expression.name.text) &&
    isContracts(call.expression.expression, contracts)
  );
}

const isArgument = (use) =>
  ts.isCallExpression(use.parent) && use.parent.arguments.includes(use);

const isKnownRequestUse = (use) =>
  isArgument(use) ||
  (ts.isPropertyAccessExpression(use.parent) &&
    use.parent.expression === use &&
    REQUEST_FIELDS.has(use.parent.name.text));

/** 只有獨立一句的 reply.header(…)；鏈式呼叫可能接著送出內容。 */
const isKnownReplyUse = (use) =>
  isArgument(use) ||
  (ts.isPropertyAccessExpression(use.parent) &&
    use.parent.expression === use &&
    use.parent.name.text === 'header' &&
    ts.isCallExpression(use.parent.parent) &&
    use.parent.parent.expression === use.parent &&
    ts.isExpressionStatement(use.parent.parent.parent));

function inspectParameter(method, parameter, context) {
  const { nest } = context;
  const violations = [];
  const kinds = decoratorsOf(parameter, nest);
  const simple = ts.isIdentifier(parameter.name);
  const name = parameter.name.getText();
  const uses = simple ? usesOf(method, name) : [];
  for (const kind of kinds) {
    const rule = INPUT_RULES[kind];
    if (rule) {
      const fix =
        kind === 'Param'
          ? `@Param ${name} 的每一次使用都必須是 pathParam(<contracts schema>, ${name})。`
          : `@${kind} ${name} 的每一次使用都必須是 contracts schema 的 .parse(${name})，之後只用 parse 的結果。`;
      if (!simple)
        violations.push({
          rule,
          param: name,
          fix: `@${kind} 不要直接解構，否則看不出有沒有驗證；先收成一個參數。${fix}`
        });
      else if (
        uses.length === 0 ||
        !uses.every((use) => validatedUse(use, kind, context))
      )
        violations.push({ rule, param: name, fix });
    } else if (kind === 'Req' || kind === 'Request') {
      if (!simple || !uses.every(isKnownRequestUse))
        violations.push({
          rule: 'raw-request',
          param: name,
          fix: `@Req() 只能讀 ${[...REQUEST_FIELDS].join('、')}，或整個傳給函式；輸入請用 @Body()／@Query()／@Param() 加 contracts schema。`
        });
    } else if (kind === 'Res' || kind === 'Response') {
      if (!simple || !uses.every(isKnownReplyUse))
        violations.push({
          rule: 'raw-reply',
          param: name,
          fix: '@Res() 只能用單獨一句 reply.header(…) 設標頭，或整個傳給函式；回應內容要 return admitResponse(…)。'
        });
    } else if (!NEUTRAL_PARAMETERS.has(kind))
      violations.push({
        rule: 'unknown-decorator',
        param: name,
        fix: `不認得參數裝飾器 @${kind.replace(/^\?/, '')}，無法判斷輸入有沒有驗證；請在 endpoints.mjs 加上它的規則。`
      });
  }
  return violations;
}

function inspectClass(classNode, imports) {
  const { nest } = imports;
  const found = [];
  let endpoints = 0;
  const add = (node, method, violation) =>
    found.push({ node, method, ...violation });
  const className = classNode.name?.text ?? '(anonymous)';
  if (
    classNode.heritageClauses?.some(
      (clause) => clause.token === ts.SyntaxKind.ExtendsKeyword
    )
  )
    add(classNode, className, {
      rule: 'inheritance',
      fix: 'controller 不要繼承；繼承來的端點這支檢查看不到。'
    });
  const byName = new Map();
  for (const member of classNode.members)
    if (ts.isMethodDeclaration(member))
      byName.set(member.name.getText(), member);
  for (const member of classNode.members) {
    if (ts.isConstructorDeclaration(member)) continue;
    const name = member.name?.getText() ?? '(member)';
    const decorators = decoratorsOf(member, nest);
    for (const decorator of decorators)
      if (!HTTP_DECORATORS.has(decorator) && !NEUTRAL_DECORATORS.has(decorator))
        add(member, name, {
          rule: 'unknown-decorator',
          fix: `不認得裝飾器 @${decorator.replace(/^\?/, '')}，無法判斷它是不是端點；請在 endpoints.mjs 登記。`
        });
    if (!decorators.some((decorator) => HTTP_DECORATORS.has(decorator)))
      continue;
    endpoints += 1;
    if (!ts.isMethodDeclaration(member)) {
      add(member, name, {
        rule: 'response',
        fix: '端點要寫成一般的類別方法。'
      });
      continue;
    }
    if (rawReturns(member, { ...imports, byName }).length > 0)
      add(member, name, {
        rule: 'response',
        fix: '每一個 return 都必須是 admitResponse(<contracts schema>, value)（可經同類別的 this.<方法>()，或先存成變數）。'
      });
    for (const parameter of member.parameters)
      for (const violation of inspectParameter(member, parameter, imports))
        add(member, name, violation);
  }
  return { found, endpoints };
}

function reachableFiles(sources) {
  const seen = new Set();
  const queue = [ENTRY];
  while (queue.length > 0) {
    const current = queue.pop();
    if (seen.has(current) || !sources.has(current)) continue;
    seen.add(current);
    for (const specifier of importSpecifiers(sources.get(current))) {
      if (!specifier.startsWith('.')) continue;
      const parts =
        `${current.slice(0, current.lastIndexOf('/') + 1)}${specifier}`
          .replace(/\.js$/, '.ts')
          .split('/');
      const out = [];
      for (const part of parts) {
        if (part === '' || part === '.') continue;
        if (part === '..') out.pop();
        else out.push(part);
      }
      queue.push(out.join('/'));
    }
  }
  return seen;
}

/**
 * @param {{ files: {path: string, content: string}[], inventory: any,
 *   exceptions?: {controller: string, method: string, rule: string,
 *     param?: string, reason: string}[] }} input
 */
export function checkEndpoints({ files, inventory, exceptions = [] }) {
  const violations = [];
  const sources = new Map(files.map((file) => [file.path, file.content]));
  const reachable = reachableFiles(sources);
  // 真實檔案的 unrouted 是「路徑 → 理由」物件；測試用陣列，兩種都接受。
  const listed = inventory?.unrouted ?? {};
  const unrouted = new Set(
    (Array.isArray(listed) ? listed : Object.keys(listed)).map(
      (key) => `apps/api/${key}`
    )
  );
  const used = new Set();
  let endpoints = 0;
  let controllers = 0;

  for (const file of files) {
    const sourceFile = ts.createSourceFile(
      file.path,
      file.content,
      ts.ScriptTarget.Latest,
      true
    );
    const nest = importsFrom(sourceFile, NEST);
    const imports = {
      nest,
      contracts: importsFrom(sourceFile, CONTRACTS),
      helpers: importsFrom(sourceFile, HELPERS)
    };
    const classes = [];
    walk(sourceFile, (child) => {
      if (
        ts.isClassLike(child) &&
        (decoratorsOf(child, nest).some((name) =>
          /^\??Controller$/.test(name)
        ) ||
          child.members.some((member) =>
            decoratorsOf(member, nest).some((name) => HTTP_DECORATORS.has(name))
          ))
      )
        classes.push(child);
    });
    if (classes.length === 0) continue;
    controllers += 1;

    for (const classNode of classes) {
      const result = inspectClass(classNode, imports);
      endpoints += result.endpoints;
      for (const { node, method, rule, param, fix } of result.found) {
        const index = exceptions.findIndex(
          (entry) =>
            entry.controller === file.path &&
            entry.method === method &&
            entry.rule === rule &&
            entry.param === param
        );
        if (index >= 0) used.add(index);
        else
          violations.push({
            at: `${file.path}:${
              sourceFile.getLineAndCharacterOfPosition(
                node.getStart(sourceFile)
              ).line + 1
            }`,
            rule,
            fix: `${method}：${fix}`
          });
      }
    }
    if (!reachable.has(file.path) && !unrouted.has(file.path))
      violations.push({
        at: `${file.path}:1`,
        rule: 'wiring',
        fix: '從 main.ts 走不到，也沒列在 apps/api/unrouted-inventory.json；接上模組或登記為未接線。'
      });
  }

  exceptions.forEach((entry, index) => {
    const at = 'scripts/population-checks/endpoint-exceptions.json';
    const label = [entry.controller, entry.method, entry.rule, entry.param]
      .filter(Boolean)
      .join(' ');
    if (!entry.reason?.trim())
      violations.push({
        at,
        rule: 'missing-reason',
        fix: `例外 ${label} 沒有寫理由。`
      });
    if (!used.has(index))
      violations.push({
        at,
        rule: 'unused-exception',
        fix: `例外 ${label} 沒有對應的違規；請刪除。`
      });
  });

  return { violations, endpoints, controllers, exceptionsUsed: used.size };
}
