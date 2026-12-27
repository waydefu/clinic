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

  it('fails when the privacy page says it collects the request tag again', () => {
    const page = join(sandbox, 'apps/web/public/privacy.html');
    const original = readFileSync(page, 'utf8');
    writeFileSync(
      page,
      original.replace(
        '<li>聯絡電話</li>',
        '<li>聯絡電話</li><li>需求標籤</li>'
      )
    );
    try {
      const result = run(sandbox);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('lists a request tag');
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
