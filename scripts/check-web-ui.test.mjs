import { spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// check-web-ui.mjs 沒有匯出，只能當 CLI 跑：它從目前工作目錄讀 apps/web 與
// tests/e2e/support。在暫存目錄放一份副本，才能在不動工作樹的情況下製造違規。

const root = fileURLToPath(new URL('../', import.meta.url));
const gate = join(root, 'scripts/check-web-ui.mjs');
let sandbox;

function run(cwd) {
  return spawnSync(process.execPath, [gate], { cwd, encoding: 'utf8' });
}

beforeAll(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'check-web-ui-'));
  cpSync(join(root, 'apps/web'), join(sandbox, 'apps/web'), {
    recursive: true
  });
  cpSync(join(root, 'tests/e2e/support'), join(sandbox, 'tests/e2e/support'), {
    recursive: true
  });
});
afterAll(() => rmSync(sandbox, { recursive: true, force: true }));

describe('check-web-ui gate', () => {
  it('passes on an unmodified copy of the web sources', () => {
    const result = run(sandbox);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Modular test-only UI guard passed');
  });

  it('fails and names the finding when robots.txt stops pointing at the sitemap', () => {
    const robots = join(sandbox, 'apps/web/public/robots.txt');
    const original = readFileSync(robots, 'utf8');
    writeFileSync(robots, original.replaceAll('Sitemap:', 'Removed:'));
    try {
      const result = run(sandbox);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('Modular test-only UI guard failed:');
      expect(result.stderr).toContain(
        'robots.txt does not point to a Sitemap.'
      );
    } finally {
      writeFileSync(robots, original);
    }
  });

  // 告知少說一件、說錯一件、少一節、不再說是草稿，或露出內部代號，都要紅。
  it.each([
    [
      '又說會收需求標籤',
      '國籍（本國或外國）',
      '國籍（本國或外國）、需求標籤',
      'lists a request tag'
    ],
    [
      '年限改了',
      '<span>3 年</span>',
      '<span>5 年</span>',
      'no longer says: 誰做了什麼的紀錄：3 年.'
    ],
    [
      '少寫一種看得到的人',
      '<li>診所委託、幫忙約診的人員。</li>',
      '',
      'no longer says: 診所委託、幫忙約診的人員.'
    ],
    [
      '日曆標題的字少寫一種',
      '「取消」或「爽約」',
      '或「取消」',
      'no longer says: 標題會加上「已到診」「改期」「取消」或「爽約」.'
    ],
    [
      '操作紀錄會寫到客人的名字',
      '做了什麼，不寫您的姓名、電話、生日',
      '做了什麼',
      'no longer says: 哪一位員工在什麼時候做了什麼，不寫您的姓名、電話、生日.'
    ],
    [
      '數次數時不換成編號',
      '把電話和網路位址換成編號來數次數',
      '用電話和網路位址來數次數',
      'no longer says: 把電話和網路位址換成編號來數次數.'
    ],
    [
      '編號不刪了',
      '大多 30 到 90 天就刪',
      '會一直留著',
      'no longer says: 系統處理用的編號（不含姓名、電話）：大多 30 到 90 天就刪；'
    ],
    [
      '次數不刪了',
      '過期後刪除，通常在一天內',
      '跟著系統留著',
      'no longer says: 擋掉亂試的次數：過期後刪除，通常在一天內.'
    ],
    [
      '日曆垃圾桶沒說留多久',
      '日曆的垃圾桶最多再留',
      '日曆的垃圾桶還會留',
      'no longer says: 日曆的垃圾桶最多再留 30 天，備份照上面的時間慢慢消失.'
    ],
    [
      '會給別人',
      '不會給其他人',
      '也會給合作的廠商',
      'no longer says: 除了法律規定，或您另外同意，不會給其他人.'
    ],
    [
      '刪除和匯出不用再驗證',
      '刪除和匯出資料要再驗證一次',
      '刪除和匯出資料照平常登入就可以',
      'no longer says: 刪除和匯出資料要再驗證一次.'
    ],
    [
      '少一節',
      'aria-labelledby="s9"',
      'aria-labelledby="removed"',
      'has no section s9'
    ],
    [
      '標題換了',
      '四、存多久',
      '四、保存期間',
      'section s4 is no longer titled 四、存多久'
    ],
    [
      '不說是草稿了',
      '草稿，尚未生效',
      '已生效',
      'no longer says it is a draft'
    ],
    [
      '露出內部代號',
      '資料庫和備份放在臺灣。',
      '資料庫和備份放在臺灣（asia-east1）。',
      'shows an internal code to readers: asia-east1'
    ]
  ])('fails when the privacy page changes: %s', (_label, from, to, finding) => {
    const page = join(sandbox, 'apps/web/public/privacy.html');
    const original = readFileSync(page, 'utf8');
    expect(original).toContain(from);
    writeFileSync(page, original.replace(from, to));
    try {
      const result = run(sandbox);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(finding);
    } finally {
      writeFileSync(page, original);
    }
  });

  // 分成小檔寫的三個檔：原檔和小檔都要看，而且看的是目前工作目錄的那一份。
  it.each([
    'admin-bootstrap.js',
    'modules/admin-bootstrap/bell.js',
    'modules/admin-view.js',
    'patient-app.js',
    'modules/patient-app/form.js'
  ])('fails on an injected input without a binding in %s', (path) => {
    const file = join(sandbox, 'apps/web/public', path);
    const original = readFileSync(file, 'utf8');
    writeFileSync(file, `${original}\nexport const planted = '<input>';\n`);
    try {
      const result = run(sandbox);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('injects an <input>');
    } finally {
      writeFileSync(file, original);
    }
  });

  it.each([
    ['index.html', '<input name="national-id" />', 'admin input'],
    ['index.html', '<select></select>', 'admin input'],
    [
      'index.html',
      '<textarea data-id="release-summary"></textarea>',
      'textarea'
    ],
    ['patient.html', '<input name="national-id" />', 'patient data input'],
    ['patient.html', '<textarea></textarea>', 'patient data input']
  ])('fails on an unregistered control in %s: %s', (page, control, kind) => {
    const file = join(sandbox, 'apps/web/public', page);
    const original = readFileSync(file, 'utf8');
    writeFileSync(file, original.replace('</body>', `${control}</body>`));
    try {
      const result = run(sandbox);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(kind);
    } finally {
      writeFileSync(file, original);
    }
  });
});
