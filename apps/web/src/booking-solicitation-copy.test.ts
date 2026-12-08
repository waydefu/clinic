import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// P13 / S4-4: the booking page must carry no medical solicitation wording.
// Basis: 醫療法第 61 條 and 衛署醫字第0940203047號公告 (gifts, discounts,
// lotteries, vouchers, interest-free / instalment / low-down-payment /
// pay-after-treatment offers) plus efficacy claims.
const BANNED = [
  '贈品',
  '贈送',
  '折扣',
  '優惠',
  '打折',
  '折價',
  '免費',
  '抽獎',
  '禮券',
  '抵用券',
  '現金券',
  '分期',
  '無息',
  '零利率',
  '頭期款',
  '先治療後付款',
  '保證',
  '根治',
  '療效',
  '治癒',
  '無副作用',
  '非侵入'
];

// Legitimate uses: banned term -> sentence fragments allowed to contain it.
// Currently empty: the files contain no banned term. Add an entry, with an
// explanation, only for a non-promotional use.
const ALLOWLIST: Record<string, string[]> = {};

const read = (name: string) =>
  readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8');

// Visible text only: drop comments, script/style blocks and tags.
function visibleText(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<[^>]+>/g, ' ');
}

function stringLiterals(js: string): string[] {
  const out: string[] = [];
  const re = /'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g;
  for (const m of js.matchAll(re)) out.push(m[1] ?? m[2] ?? m[3] ?? '');
  return out;
}

function hits(chunks: string[]): string[] {
  const found: string[] = [];
  for (const chunk of chunks) {
    for (const term of BANNED) {
      if (!chunk.includes(term)) continue;
      const allowed = (ALLOWLIST[term] ?? []).some((frag) =>
        chunk.includes(frag)
      );
      if (!allowed) found.push(`${term}: ${chunk.slice(0, 60)}`);
    }
  }
  return found;
}

describe('booking page solicitation wording (P13)', () => {
  it('patient.html visible text has no banned term', () => {
    expect(hits([visibleText(read('patient.html'))])).toEqual([]);
  });

  it('patient-app.js string literals have no banned term', () => {
    expect(hits(stringLiterals(read('patient-app.js')))).toEqual([]);
  });

  it('the scanner detects a banned term (self-check)', () => {
    expect(hits([visibleText('<p>預約即送贈品</p>')])).not.toEqual([]);
    expect(hits(stringLiterals("const a = '首次免費';"))).not.toEqual([]);
  });
});
