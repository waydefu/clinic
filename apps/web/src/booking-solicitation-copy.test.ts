import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// @ts-expect-error — the repository gate is plain ESM with no type declarations.
import { sourceWithParts } from '../../../scripts/web-merge.mjs';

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

// Legitimate uses: banned term -> exact phrases allowed to contain it.
// Add an entry, with an explanation, only for a non-promotional use.
const ALLOWLIST: Record<string, string[]> = {
  // Disclaimer that a social-media message is not answered in real time;
  // it promises nothing about treatment (patient-contact.js).
  保證: ['社群訊息不保證即時回覆']
};

// Booking-page copy modules scanned in addition to patient-app.js.
const MODULES = [
  'constants.js',
  'state-schema.js',
  'patient-contact.js',
  'policy-dialog.js'
];

const read = (name: string) =>
  readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8');

const ATTRS = new RegExp(
  '\\b(?:content|aria-label|placeholder|alt|title)\\s*=\\s*' +
    '(?:"([^"]*)"|\'([^\']*)\')',
  'gi'
);
const JSON_LD = /<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi;

// Visible text, attribute values and JSON-LD; comments, other scripts and
// styles are dropped.
function htmlChunks(html: string): string[] {
  // 用字串拼出 HTML 註解樣式：regex 字面值裡的 HTML 註解開頭會讓 Semgrep 解析失敗
  // （JS 舊語法把它當註解開頭），SAST 閘因此中斷。
  const body = html.replace(new RegExp('<!' + '--[\\s\\S]*?--' + '>', 'g'), '');
  const chunks = [...body.matchAll(ATTRS)].map((m) => m[1] ?? m[2] ?? '');
  for (const m of body.matchAll(JSON_LD)) chunks.push(m[1] ?? '');
  chunks.push(
    body.replace(/<(script|style)[\s\S]*?<\/\1>/gi, '').replace(/<[^>]+>/g, ' ')
  );
  return chunks;
}

// Whole source minus comments: no string-literal extraction, so nested
// template literals cannot hide text.
function jsSource(js: string): string {
  return js.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, '$1');
}

function hits(chunks: string[]): string[] {
  const found: string[] = [];
  for (const chunk of chunks) {
    for (const term of BANNED) {
      const spans = (ALLOWLIST[term] ?? []).flatMap((frag) => {
        const out: Array<[number, number]> = [];
        let i = chunk.indexOf(frag);
        while (i !== -1) {
          out.push([i, i + frag.length]);
          i = chunk.indexOf(frag, i + 1);
        }
        return out;
      });
      let at = chunk.indexOf(term);
      while (at !== -1) {
        const pos = at;
        if (!spans.some(([lo, hi]) => pos >= lo && pos < hi)) {
          const ctx = chunk.slice(Math.max(0, pos - 20), pos + 40);
          found.push(`${term}: ${ctx}`);
        }
        at = chunk.indexOf(term, at + 1);
      }
    }
  }
  return found;
}

describe('booking page solicitation wording (P13)', () => {
  it('patient.html text, attributes and JSON-LD have no banned term', () => {
    expect(hits(htmlChunks(read('patient.html')))).toEqual([]);
  });

  it('patient-app.js has no banned term', () => {
    expect(hits([jsSource(sourceWithParts('patient-app.js'))])).toEqual([]);
  });

  it.each(MODULES)('modules/%s has no banned term', (name) => {
    expect(hits([jsSource(read(`modules/${name}`))])).toEqual([]);
  });

  it('the scanner detects a banned term (self-check)', () => {
    expect(hits(htmlChunks('<p>預約即送贈品</p>'))).not.toEqual([]);
    expect(hits(htmlChunks('<meta content="首次免費">'))).not.toEqual([]);
    expect(hits(htmlChunks('<input placeholder="優惠碼">'))).not.toEqual([]);
    const ld = '<script type="application/ld+json">{"a":"折扣"}</script>';
    expect(hits(htmlChunks(ld))).not.toEqual([]);
    expect(hits([jsSource("const a = '首次免費';")])).not.toEqual([]);
    // A banned term hidden inside a nested template literal is still found.
    expect(hits([jsSource('const a = `x ${`${b}分期`}`;')])).not.toEqual([]);
    // Commented-out text is ignored.
    expect(hits([jsSource('// 免費\nconst a = 1;')])).toEqual([]);
  });

  it('the allowlist is exact: other uses of the term still fail', () => {
    expect(hits(['社群訊息不保證即時回覆'])).toEqual([]);
    expect(hits(['我們保證有效'])).not.toEqual([]);
  });
});
