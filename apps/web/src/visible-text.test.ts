import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

// 看不見的零寬空格混在文字裡，複製、搜尋、報讀和比對字串都會壞。可以換行的地方用 <wbr>，
// 或由樣式產生（styles.css 的 .cut），都不在文字裡。
const ZERO_WIDTH =
  /\u{200B}|\\u200b|\\u\{0*200b\}|\\x\{0*200b\}|&#8203;|&#x0*200b;|&ZeroWidthSpace;|String\.fromCharCode\((?:8203|0x200b)\)/iu;

const root = fileURLToPath(new URL('../', import.meta.url));
const sources = ['public', 'src'].flatMap((folder) =>
  readdirSync(`${root}${folder}`, { recursive: true, encoding: 'utf8' })
    .map((file) => `${folder}/${file.replaceAll('\\', '/')}`)
    .filter(
      (file) =>
        /\.(?:js|html|css|json|webmanifest)$/.test(file) &&
        !file.startsWith('public/vendor/')
    )
);

describe('畫面文字裡沒有零寬空格', () => {
  it('網頁的原始檔都沒有，也沒有它的寫法', () => {
    expect(sources).toContain('public/patient.html');
    expect(sources).toContain('src/calendar-pilot-entry.js');
    const found = sources.flatMap((file) =>
      readFileSync(`${root}${file}`, 'utf8')
        .split('\n')
        .flatMap((line, at) =>
          ZERO_WIDTH.test(line) ? [`${file}:${at + 1}`] : []
        )
    );
    expect(found).toEqual([]);
  });

  it.each([
    ['字元本身', `最新的${String.fromCodePoint(0x200b)}清單`],
    ['跳脫寫法', "'最新的\\u200b清單'"],
    ['大寫', "'最新的\\u200B清單'"],
    ['大括號', "'最新的\\u{200b}清單'"],
    ['HTML 十進位', '最新的&#8203;清單'],
    ['HTML 十六進位', '最新的&#x200B;清單'],
    ['HTML 名稱', '最新的&ZeroWidthSpace;清單']
  ])('放進去就會被抓到：%s', (_name, line) => {
    expect(ZERO_WIDTH.test(line)).toBe(true);
  });

  it('<wbr> 與樣式產生的換行點不算', () => {
    expect(ZERO_WIDTH.test('最新的<wbr>清單')).toBe(false);
    expect(ZERO_WIDTH.test("content: '\\200b';")).toBe(false);
  });
});
