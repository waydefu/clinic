import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { stripComments } from './architecture-rules.mjs';

// 邊界 (c)：交易內不呼叫外部服務。Firestore 交易會重試，callback 內的外部呼叫
// （Calendar、HTTP、寄信）會被重複執行，且回滾不了。外部效果只能經 outbox 在
// 交易提交後由 worker 送出（ADR-0002）。此檔同時是護欄與它的違規樣本。

// shortcut: 以括號配對找 callback（略過 '' "" `` 字面值；識別字引數則找呼叫點之前
// 最近的 `const <id> = async`；其他形式的引數一律 fail closed），callback 內呼叫的
// helper 函式不追；改用 TypeScript AST 時再升級。
const EXTERNAL_CALL =
  /\bfetch\s*\(|googleapis|\bgoogle\.calendar\b|\bcalendar\.events\b|\bnodemailer\b|\bsendMail\s*\(|\baxios\b|\bhttps?\.request\s*\(|\bGoogleSyncClient\b/u;

// 從 from 起掃到最外層括號收合（或 untilSemicolon 時掃到深度 0 的 `;`），略過字串字面值。
function scanEnd(text, from, untilSemicolon) {
  let depth = 0;
  let index = from;
  while (index < text.length) {
    const char = text[index];
    if (char === "'" || char === '"' || char === '`') {
      index += 1;
      while (index < text.length && text[index] !== char)
        index += text[index] === '\\' ? 2 : 1;
    } else if ('([{'.includes(char)) depth += 1;
    else if (')]}'.includes(char)) {
      depth -= 1;
      if (depth < 0) return index;
    } else if (untilSemicolon && char === ';' && depth === 0) return index;
    index += 1;
  }
  return text.length;
}

export function externalCallsInTransactions(source) {
  const text = stripComments(source);
  const findings = [];
  for (const match of text.matchAll(/\brunTransaction\s*(?:<[^>]*>)?\s*\(/gu)) {
    const start = match.index + match[0].length;
    const args = text.slice(start, scanEnd(text, start, false));
    const identifier = /^\s*([A-Za-z_$][\w$]*)\s*(?:,|$)/u.exec(args)?.[1];
    let body = args;
    if (
      identifier === undefined &&
      !/^\s*(?:async\b|function\b|\()/u.test(args)
    ) {
      findings.push(`unresolved callback ${args.trim().slice(0, 40)}`);
      continue;
    }
    if (identifier !== undefined) {
      // The definition in scope is the nearest one before the call.
      const definition = [
        ...text.matchAll(
          new RegExp(
            `\\bconst\\s+${identifier.replaceAll('$', '\\$')}\\s*(?::[^=]*)?=\\s*async\\b`,
            'gu'
          )
        )
      ]
        .filter((candidate) => candidate.index < match.index)
        .at(-1);
      if (definition === undefined) {
        findings.push(`unresolved callback ${identifier}`);
        continue;
      }
      const from = definition.index + definition[0].length;
      body = text.slice(from, scanEnd(text, from, true));
    }
    const hit = EXTERNAL_CALL.exec(body);
    if (hit !== null) findings.push(hit[0].trim());
  }
  return findings;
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

  it('finds no external call inside any transaction in product source', () => {
    const offenders = [];
    for (const directory of ['apps/api/src', 'apps/worker/src']) {
      for (const file of productSources(join(root, directory))) {
        const findings = externalCallsInTransactions(
          readFileSync(file, 'utf8')
        );
        if (findings.length > 0)
          offenders.push(`${relative(root, file)}: ${findings.join(', ')}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
