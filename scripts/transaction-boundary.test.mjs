import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { stripComments } from './architecture-rules.mjs';

// 邊界 (c)：交易內不呼叫外部服務。Firestore 交易會重試，callback 內的外部呼叫
// （Calendar、HTTP、寄信）會被重複執行，且回滾不了。外部效果只能經 outbox 在
// 交易提交後由 worker 送出（ADR-0002）。此檔同時是護欄與它的違規樣本。

// shortcut: 以括號配對找 callback，字串內的括號不處理；改用 TypeScript AST 時再升級。
const EXTERNAL_CALL =
  /\bfetch\s*\(|googleapis|\bgoogle\.calendar\b|\bcalendar\.events\b|\bnodemailer\b|\bsendMail\s*\(|\baxios\b|\bhttps?\.request\s*\(|\bGoogleSyncClient\b/u;

export function externalCallsInTransactions(source) {
  const text = stripComments(source);
  const findings = [];
  for (const match of text.matchAll(/\brunTransaction\s*\(/gu)) {
    let depth = 1;
    let index = match.index + match[0].length;
    const start = index;
    while (index < text.length && depth > 0) {
      if (text[index] === '(') depth += 1;
      else if (text[index] === ')') depth -= 1;
      index += 1;
    }
    const hit = EXTERNAL_CALL.exec(text.slice(start, index));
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
