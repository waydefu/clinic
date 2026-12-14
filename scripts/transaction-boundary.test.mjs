import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { stripComments } from './architecture-rules.mjs';

// 邊界 (c)：交易內不呼叫外部服務。Firestore 交易會重試，callback 內的外部呼叫
// （Calendar、HTTP、寄信）會被重複執行，且回滾不了。外部效果只能經 outbox 在
// 交易提交後由 worker 送出（ADR-0002）。此檔同時是護欄與它的違規樣本。
//
// 以 TypeScript AST 找每個 `runTransaction(callback)`：callback 是函式字面值，或依
// 作用域綁定到 const／function 宣告的識別字；其他形式一律 fail closed。callback
// 內呼叫的函式與方法，只要宣告在掃描的來源裡（同檔或相對 import），就遞移地一併
// 檢查。
// shortcut: 只追掃描來源內有本體的宣告；經 path alias 或套件 import 的函式、動態
// 分派（傳進來的函式參數、沒有型別的物件）不追；要追時改成以 tsconfig 建 program。
const EXTERNAL_CALL =
  /\bfetch\s*\(|googleapis|\bgoogle\.calendar\b|\bcalendar\.events\b|\bnodemailer\b|\bsendMail\s*\(|\baxios\b|\bhttps?\.request\s*\(|\bGoogleSyncClient\b/u;

function programOf(sources) {
  const files = new Map(
    sources.map(({ path, text }) => [
      path,
      ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
    ])
  );
  const host = {
    getSourceFile: (name) => files.get(name),
    getDefaultLibFileName: () => '/lib.d.ts',
    writeFile: () => {},
    getCurrentDirectory: () => '/',
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    fileExists: (name) => files.has(name),
    readFile: (name) => files.get(name)?.text
  };
  const program = ts.createProgram({
    rootNames: [...files.keys()],
    options: {
      noLib: true,
      types: [],
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler
    },
    host
  });
  return { files, checker: program.getTypeChecker() };
}

function functionLike(node) {
  if (node === undefined) return undefined;
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node))
    node = node.expression;
  return ts.isArrowFunction(node) ||
    ts.isFunctionExpression(node) ||
    ts.isFunctionDeclaration(node) ||
    ts.isMethodDeclaration(node)
    ? node
    : undefined;
}

function declaredSymbol(checker, node) {
  let symbol = checker.getSymbolAtLocation(node);
  if (symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0)
    symbol = checker.getAliasedSymbol(symbol);
  return symbol;
}

// The function bodies a callee may run, if it is declared in a scanned file.
function calleeBodies(checker, files, callee) {
  const name = ts.isPropertyAccessExpression(callee) ? callee.name : callee;
  if (!ts.isIdentifier(name) && !ts.isPrivateIdentifier(name)) return [];
  const bodies = [];
  for (const declaration of declaredSymbol(checker, name)?.declarations ?? []) {
    if (!files.has(declaration.getSourceFile().fileName)) continue;
    const fn =
      functionLike(declaration) ??
      ((ts.isVariableDeclaration(declaration) ||
        ts.isPropertyDeclaration(declaration)) &&
        functionLike(declaration.initializer));
    if (fn?.body !== undefined) bodies.push(fn);
  }
  return bodies;
}

// The callback passed to runTransaction, or undefined when it cannot be followed.
function callbackOf(checker, argument) {
  const literal = functionLike(argument);
  if (literal !== undefined) return literal;
  if (argument === undefined || !ts.isIdentifier(argument)) return undefined;
  const declaration = declaredSymbol(checker, argument)?.valueDeclaration;
  if (declaration !== undefined && ts.isFunctionDeclaration(declaration))
    return declaration.body === undefined ? undefined : declaration;
  if (
    declaration === undefined ||
    !ts.isVariableDeclaration(declaration) ||
    (declaration.parent.flags & ts.NodeFlags.Const) === 0
  )
    return undefined;
  return functionLike(declaration.initializer);
}

// The first external call in fn or in any scanned function it calls, with the
// chain of helper names that leads there.
function externalCallIn(checker, files, fn) {
  const seen = new Set([fn]);
  const queue = [{ fn, via: [] }];
  while (queue.length > 0) {
    const { fn: current, via } = queue.shift();
    const hit = EXTERNAL_CALL.exec(stripComments(current.body.getText()));
    if (hit !== null)
      return via.length === 0
        ? hit[0].trim()
        : `${hit[0].trim()} via ${via.join(' > ')}`;
    const visit = (node) => {
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        for (const body of calleeBodies(checker, files, node.expression)) {
          if (seen.has(body)) continue;
          seen.add(body);
          const name = ts.isPropertyAccessExpression(node.expression)
            ? node.expression.name.getText()
            : node.expression.getText();
          queue.push({ fn: body, via: [...via, name] });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(current.body);
  }
  return undefined;
}

/** Findings per scanned file: `[path, findings[]]` for every file with one. */
export function transactionBoundaryFindings(sources) {
  const { files, checker } = programOf(sources);
  const result = [];
  for (const [path, file] of files) {
    const findings = [];
    const visit = (node) => {
      if (
        ts.isCallExpression(node) &&
        (ts.isPropertyAccessExpression(node.expression)
          ? node.expression.name.text
          : node.expression.getText()) === 'runTransaction'
      ) {
        const argument = node.arguments[0];
        const callback = callbackOf(checker, argument);
        if (callback === undefined) {
          findings.push(
            `unresolved callback ${(argument?.getText() ?? '').slice(0, 40)}`
          );
        } else {
          const hit = externalCallIn(checker, files, callback);
          if (hit !== undefined) findings.push(hit);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
    if (findings.length > 0) result.push([path, findings]);
  }
  return result;
}

export function externalCallsInTransactions(source) {
  return (
    transactionBoundaryFindings([
      { path: '/sample.ts', text: source }
    ])[0]?.[1] ?? []
  );
}

const root = fileURLToPath(new URL('../', import.meta.url));

function productSources(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...productSources(path));
    else if (/\.ts$/u.test(entry.name) && !/\.test\.ts$/u.test(entry.name))
      files.push(path);
  }
  return files;
}

describe('boundary (c): no external call inside a transaction', () => {
  it('rejects a fetch inside a transaction callback', () => {
    const sample = `
      await db.runTransaction(async (transaction) => {
        transaction.set(ref, value);
        await fetch('https://example.invalid/notify');
      });`;
    expect(externalCallsInTransactions(sample)).toEqual(['fetch(']);
  });

  it('rejects a Calendar client call inside a transaction callback', () => {
    const sample = `
      return this.db.runTransaction(async (tx) => {
        await calendar.events.insert({ requestBody });
      });`;
    expect(externalCallsInTransactions(sample)).toEqual(['calendar.events']);
  });

  it('accepts an external call made after the transaction commits', () => {
    const sample = `
      await db.runTransaction(async (transaction) => {
        transaction.set(outboxRef, job);
      });
      await fetch('https://example.invalid/after-commit');`;
    expect(externalCallsInTransactions(sample)).toEqual([]);
  });

  it('ignores an external call that only appears in a comment', () => {
    const sample = `await db.runTransaction(async (tx) => {
      // fetch( here is forbidden
      tx.get(ref);
    });`;
    expect(externalCallsInTransactions(sample)).toEqual([]);
  });

  it('does not stop matching at a bracket inside a string literal', () => {
    const sample = `db.runTransaction(async (tx)=>{ log(')'); await fetch('x'); })`;
    expect(externalCallsInTransactions(sample)).toEqual(['fetch(']);
  });

  it('scans a callback passed by identifier', () => {
    const bad = `const work = async (tx) => { await fetch('x'); };
      await this.db.runTransaction(work);`;
    expect(externalCallsInTransactions(bad)).toEqual(['fetch(']);
    const clean = `const work = async (tx) => { tx.get(ref); };
      await this.db.runTransaction(work);
      await fetch('after');`;
    expect(externalCallsInTransactions(clean)).toEqual([]);
  });

  it('resolves a reused identifier to the nearest definition before each call', () => {
    const sample = `function a() { const work = async (tx) => { tx.get(r); };
        return db.runTransaction(work); }
      function b() { const work = async (tx) => { await fetch('x'); };
        return db.runTransaction(work); }`;
    expect(externalCallsInTransactions(sample)).toEqual(['fetch(']);
  });

  it('matches a call with a type argument', () => {
    const sample = `db.runTransaction<void>(async (tx) => { await fetch('x'); });`;
    expect(externalCallsInTransactions(sample)).toEqual(['fetch(']);
  });

  it('fails closed on a callback it cannot follow', () => {
    expect(externalCallsInTransactions('db.runTransaction(this.work)')).toEqual(
      ['unresolved callback this.work']
    );
    expect(
      externalCallsInTransactions('db.runTransaction(work.bind(this))')
    ).toEqual(['unresolved callback work.bind(this)']);
  });

  it('fails closed when the identifier callback has no definition', () => {
    expect(externalCallsInTransactions('db.runTransaction(work)')).toEqual([
      'unresolved callback work'
    ]);
  });

  it('follows a same-file helper and a method called inside the callback', () => {
    const helper = `async function notify() { await fetch('x'); }
      await db.runTransaction(async (tx) => { tx.get(r); await notify(); });`;
    expect(externalCallsInTransactions(helper)).toEqual(['fetch( via notify']);
    const method = `class Repo {
        private async publish() { await calendar.events.insert({}); }
        private stage(tx) { tx.set(r, v); return this.publish(); }
        save() { return this.db.runTransaction(async (tx) => this.stage(tx)); }
      }`;
    expect(externalCallsInTransactions(method)).toEqual([
      'calendar.events via stage > publish'
    ]);
    const arrow = `const send = (m) => sendMail(m);
      db.runTransaction(async (tx) => { send(tx); });`;
    expect(externalCallsInTransactions(arrow)).toEqual(['sendMail( via send']);
  });

  it('accepts helpers that only touch the transaction, including recursion', () => {
    const sample = `function walk(tx, n) { return n === 0 ? tx.get(r) : walk(tx, n - 1); }
      async function notify() { await fetch('x'); }
      await db.runTransaction(async (tx) => walk(tx, 3));
      await notify();`;
    expect(externalCallsInTransactions(sample)).toEqual([]);
  });

  it('follows a helper imported from another scanned file', () => {
    const findings = transactionBoundaryFindings([
      {
        path: '/apps/api/src/notify.ts',
        text: `export async function notifyClinic(id: string) { await fetch(id); }`
      },
      {
        path: '/apps/api/src/repo.ts',
        text: `import { notifyClinic as notify } from './notify.js';
          export const save = (db) => db.runTransaction(async (tx) => {
            tx.set(r, v);
            await notify('x');
          });`
      }
    ]);
    expect(findings).toEqual([
      ['/apps/api/src/repo.ts', ['fetch( via notify']]
    ]);
  });

  it('finds no external call inside any transaction in product source', () => {
    const sources = ['apps/api/src', 'apps/worker/src'].flatMap((directory) =>
      productSources(join(root, directory)).map((file) => ({
        path: `/${relative(root, file)}`,
        text: readFileSync(file, 'utf8')
      }))
    );
    const offenders = transactionBoundaryFindings(sources).map(
      ([path, findings]) => `${path.slice(1)}: ${findings.join(', ')}`
    );
    expect(offenders).toEqual([]);
  });
});
