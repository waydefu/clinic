import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// @ts-expect-error — the repository gate is plain ESM with no type declarations.
import { sourceWithParts } from '../../../scripts/web-merge.mjs';

// P9（2026-12-08 法律研究）：頁尾的靜態預設文字在腳本設定前、或 API 模式
// 失敗時都可能被看到，不能宣稱資料「只保存在本機」。本機模式由
// patient-app.js 明確設定這句。
const html = readFileSync(
  new URL('../public/patient.html', import.meta.url),
  'utf8'
);
const script = sourceWithParts('patient-app.js');

describe('patient env boundary default (P9)', () => {
  it('static default is neutral and makes no storage claim', () => {
    const match = /<span id="patient-env-boundary">([^<]*)<\/span>/.exec(html);
    expect(match?.[1]).toBe('內部測試頁面 · 非正式上線');
    expect(match?.[1]).not.toContain('本機');
  });

  it('local mode states the local-only storage explicitly', () => {
    expect(script).toMatch(
      /\} else \{\s*\/\/[^\n]*\n\s*elements\['patient-env-boundary'\]\.textContent = '資料只保存在本機瀏覽器';/
    );
  });
});

describe('static storage notices are neutral (P9 review)', () => {
  const OLD = [
    '輸入的資料只會留在您這台裝置的瀏覽器',
    '測試資料只存本機瀏覽器',
    '填寫的資料只會保存在我這台裝置的瀏覽器'
  ];

  it('patient.html statics carry no storage-location claim', () => {
    for (const sentence of OLD) expect(html).not.toContain(sentence);
    expect(html).toContain(
      '目前為測試版本，資料的存放位置依本頁測試模式而定。'
    );
  });

  it('local and online-preview modes set the local-only sentences', () => {
    expect(script).toContain(
      "warning: '合成測試預覽｜勿填真實患者或健康資料；測試資料只存本機瀏覽器。'"
    );
    expect(script).toContain(
      "confirmation: '我了解此頁為測試版本，填寫的資料只會保存在我這台裝置的瀏覽器。'"
    );
    // Called in both non-API branches (online preview and local).
    expect(script.match(/\n {2}applyLocalStorageNotices\(\);/g)).toHaveLength(
      2
    );
    expect(script).toMatch(
      /function applyLocalStorageNotices\(\) \{[^}]*patient-preview-warning[^}]*synthetic-confirmation-text/
    );
  });
});
