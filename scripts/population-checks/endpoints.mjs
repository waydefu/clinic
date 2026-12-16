import ts from 'typescript';

import { importSpecifiers } from '../architecture-rules.mjs';

// 端點母體檢查：每個 Nest 處理器都要把輸入與輸出接到 contracts。
//   - 回傳資料 -> admitResponse(（直接，或經同檔的 this.<方法>）
//   - @Body()／@Query() -> contracts 匯入的 schema `.parse`／`.safeParse`
//   - @Param() -> pathParam(
//   - controller 檔案從 main.ts 走得到，或列在 apps/api/unrouted-inventory.json
// 直接寫原生回應的例外列在 endpoint-exceptions.json，沒用到的例外也算失敗。
//
// Limit: worker 的 HTTP 路由（calendar-pilot-main.ts）是 node:http 的
// if 鏈，沒有裝飾器，無法用同一套 AST 規則涵蓋；它的回應已集中經
// sendValidated(schema)。若 worker 改用框架路由，再把它納入這裡。

const HTTP_DECORATORS = new Set(['Get', 'Post', 'Put', 'Patch', 'Delete']);
const INPUT_DECORATORS = new Set(['Body', 'Query', 'Param']);
const CONTRACTS = '@beauessence/contracts';
const ENTRY = 'apps/api/src/main.ts';
const CONTROLLER = /\.controller\.ts$/;

function decoratorsOf(node) {
  return (ts.canHaveDecorators(node) ? (ts.getDecorators(node) ?? []) : []).map(
    (decorator) => {
      const expr = decorator.expression;
      const callee = ts.isCallExpression(expr) ? expr.expression : expr;
      return ts.isIdentifier(callee) ? callee.text : '';
    }
  );
}

function contractsImports(sourceFile) {
  const names = new Set();
  for (const statement of sourceFile.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      statement.moduleSpecifier.text !== CONTRACTS
    )
      continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings))
      for (const element of bindings.elements) names.add(element.name.text);
  }
  return names;
}

function calls(node) {
  const found = [];
  const visit = (child) => {
    if (ts.isCallExpression(child)) found.push(child);
    ts.forEachChild(child, visit);
  };
  visit(node);
  return found;
}

const mentions = (node, name) => {
  let hit = false;
  const visit = (child) => {
    if (ts.isIdentifier(child) && child.text === name) hit = true;
    else ts.forEachChild(child, visit);
  };
  visit(node);
  return hit;
};

function methodsOf(classNode) {
  const byName = new Map();
  for (const member of classNode.members)
    if (ts.isMethodDeclaration(member) && ts.isIdentifier(member.name))
      byName.set(member.name.text, member);
  return byName;
}

// 直接呼叫 admitResponse(，或呼叫同類別的 this.<方法>() 而該方法（遞迴）有。
function admits(method, byName, seen = new Set()) {
  if (seen.has(method)) return false;
  seen.add(method);
  return calls(method).some((call) => {
    const callee = call.expression;
    if (ts.isIdentifier(callee)) return callee.text === 'admitResponse';
    if (
      ts.isPropertyAccessExpression(callee) &&
      callee.expression.kind === ts.SyntaxKind.ThisKeyword
    ) {
      const target = byName.get(callee.name.text);
      return target !== undefined && admits(target, byName, seen);
    }
    return false;
  });
}

function returnsData(method) {
  let data = false;
  const visit = (child) => {
    if (
      ts.isFunctionLike(child) &&
      child !== method &&
      !ts.isMethodDeclaration(child)
    )
      return; // 內層函式的 return 不算
    if (
      ts.isReturnStatement(child) &&
      child.expression &&
      !(
        ts.isIdentifier(child.expression) &&
        child.expression.text === 'undefined'
      )
    )
      data = true;
    ts.forEachChild(child, visit);
  };
  if (method.body) visit(method.body);
  return data;
}

function inspectMethod(method, imported, byName) {
  const violations = [];
  const decorators = decoratorsOf(method);
  if (returnsData(method) && !admits(method, byName))
    violations.push({
      rule: 'response',
      fix: '回傳值必須經 admitResponse(<contracts schema>, value)（可經同檔的 this.<私有方法>）。'
    });
  for (const parameter of method.parameters) {
    const kinds = decoratorsOf(parameter).filter((d) =>
      INPUT_DECORATORS.has(d)
    );
    if (kinds.length === 0 || !ts.isIdentifier(parameter.name)) continue;
    const name = parameter.name.text;
    const used = calls(method).filter((call) =>
      call.arguments.some((argument) => mentions(argument, name))
    );
    for (const kind of kinds) {
      if (kind === 'Param') {
        const ok = used.some(
          (call) =>
            ts.isIdentifier(call.expression) &&
            call.expression.text === 'pathParam'
        );
        if (!ok)
          violations.push({
            rule: 'param',
            fix: `@Param ${name} 必須經 pathParam(<contracts schema>, ${name})。`
          });
      } else {
        const ok = used.some((call) => {
          const callee = call.expression;
          if (!ts.isPropertyAccessExpression(callee)) return false;
          if (!['parse', 'safeParse'].includes(callee.name.text)) return false;
          const root = callee.expression;
          return ts.isIdentifier(root) && imported.has(root.text);
        });
        if (!ok)
          violations.push({
            rule: kind === 'Body' ? 'body' : 'query',
            fix: `@${kind} ${name} 必須經 contracts 匯入的 schema 的 .parse(${name})。`
          });
      }
    }
  }
  return { decorators, violations };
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
 *   exceptions?: {controller: string, method: string, rule: string, reason: string}[] }} input
 */
export function checkEndpoints({ files, inventory, exceptions = [] }) {
  const violations = [];
  const sources = new Map(files.map((file) => [file.path, file.content]));
  const reachable = reachableFiles(sources);
  const unrouted = new Set(
    Object.keys(inventory?.unrouted ?? {}).map((key) => `apps/api/${key}`)
  );
  // inventory.unrouted 在真實檔案是陣列；兩種形狀都接受。
  if (Array.isArray(inventory?.unrouted))
    for (const key of inventory.unrouted) unrouted.add(`apps/api/${key}`);
  const used = new Set();
  let endpoints = 0;
  let controllers = 0;

  for (const file of files) {
    if (!CONTROLLER.test(file.path)) continue;
    controllers += 1;
    const sourceFile = ts.createSourceFile(
      file.path,
      file.content,
      ts.ScriptTarget.Latest,
      true
    );
    const imported = contractsImports(sourceFile);
    const lineOf = (node) =>
      sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line +
      1;
    const add = (node, rule, fix, method) => {
      const key = `${file.path}::${method}::${rule}`;
      const exception = exceptions.find(
        (entry) =>
          entry.controller === file.path &&
          entry.method === method &&
          entry.rule === rule
      );
      if (exception) used.add(exceptions.indexOf(exception));
      else
        violations.push({
          at: `${file.path}:${lineOf(node)}`,
          rule,
          fix,
          key
        });
    };

    let wired = false;
    for (const statement of sourceFile.statements) {
      if (!ts.isClassDeclaration(statement)) continue;
      const byName = methodsOf(statement);
      for (const [name, method] of byName) {
        const result = inspectMethod(method, imported, byName);
        if (!result.decorators.some((d) => HTTP_DECORATORS.has(d))) continue;
        endpoints += 1;
        for (const violation of result.violations)
          add(method, violation.rule, violation.fix, name);
      }
      wired = true;
    }
    if (wired && !reachable.has(file.path) && !unrouted.has(file.path))
      violations.push({
        at: `${file.path}:1`,
        rule: 'wiring',
        fix: '從 main.ts 走不到，也沒列在 apps/api/unrouted-inventory.json；接上模組或登記為未接線。'
      });
  }

  exceptions.forEach((entry, index) => {
    if (!used.has(index))
      violations.push({
        at: 'scripts/population-checks/endpoint-exceptions.json',
        rule: 'unused-exception',
        fix: `例外 ${entry.controller} ${entry.method} ${entry.rule} 沒有對應的違規；請刪除。`
      });
  });

  return { violations, endpoints, controllers, exceptionsUsed: used.size };
}
