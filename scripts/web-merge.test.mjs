import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { collectFiles, prepareSources } from './build-web.mjs';
import { planHashedBuild } from './web-build-planner.mjs';
import { MERGED_FILES, mergeFile, mergeListedFiles } from './web-merge.mjs';

const PART = 'modules/patient-app/notices.js';
/** 三個檔都在，只有預約頁分了小檔。 */
const publicFiles = (extra = {}) =>
  new Map(
    Object.entries({
      'admin-bootstrap.js': "import './modules/admin-view.js';\n",
      'modules/admin-view.js': 'export const view = 1;\n',
      'modules/ui.js': 'export const text = (value) => String(value);\n',
      'patient-app.js': [
        "import { text } from './modules/ui.js';",
        "import { notice } from './modules/patient-app/notices.js';",
        "document.title = text(notice('entry'));",
        "export const lazy = () => import('./modules/admin-view.js');",
        ''
      ].join('\n'),
      [PART]: [
        "import { text } from '../ui.js';",
        "globalThis.order = ['part'];",
        "export function notice(value) { return text(value) + '部分'; }",
        "export const more = () => import('../admin-view.js');",
        ''
      ].join('\n'),
      ...extra
    })
  );
const merged = async (extra) => {
  const files = publicFiles(extra);
  await mergeListedFiles(files);
  return files;
};
const plan = (files) =>
  planHashedBuild(files, { inventory: { pages: [] }, registerText: '' });

describe('可以併檔的名單', () => {
  it('和決策登記簿核准的三個檔一模一樣，資料夾各自獨立', () => {
    const register = readFileSync(
      new URL('../docs/product/phase-1-decision-register.md', import.meta.url),
      'utf8'
    );
    const section = register
      .split(/^## /m)
      .find((part) => part.startsWith('PUBLISH-MERGE-2026-12-25'));
    const line = section.split('\n').find((row) => row.includes('**名單**'));
    const approved = [
      ...line.matchAll(/`apps\/web\/public\/([^`]+\.js)`/g)
    ].map((match) => match[1]);
    expect(section).toMatch(/^- Status: approved$/m);
    expect(Object.keys(MERGED_FILES).sort()).toEqual(approved.sort());
    expect(Object.isFrozen(MERGED_FILES)).toBe(true);
    expect(new Set(Object.values(MERGED_FILES)).size).toBe(3);
  });

  it('名單外的檔不能併', async () => {
    for (const entry of ['modules/ui.js', 'clinic-site.js', 'toString'])
      await expect(mergeFile(publicFiles(), entry)).rejects.toThrow(
        '不在可以併檔的名單'
      );
  });

  it('名單上的檔不見了就停', async () => {
    const files = publicFiles();
    files.delete('admin-bootstrap.js');
    await expect(mergeListedFiles(files)).rejects.toThrow('admin-bootstrap.js');
  });
});

describe('併檔的結果', () => {
  it('小檔併進原檔、不再單獨出貨；沒有小檔的檔一個字都不動', async () => {
    const before = publicFiles();
    const files = await merged();
    expect([...files.keys()].sort()).toEqual(
      [...before.keys()].filter((path) => path !== PART).sort()
    );
    for (const [path, content] of files)
      if (path !== 'patient-app.js') expect(content).toBe(before.get(path));
    const text = files.get('patient-app.js');
    expect(text).toContain('部分');
    // 剩下的只有 esbuild 標示來源的註解，壓縮時會拿掉。
    expect(text.replace(/^\/\/.*$/gm, '')).not.toContain(
      'modules/patient-app/'
    );
  });

  it('別的檔仍是分開匯入，小檔裡的相對路徑改成從原檔算', async () => {
    const text = (await merged()).get('patient-app.js');
    expect(text).toContain('from "./modules/ui.js"');
    expect(text.match(/import\("\.\/modules\/admin-view\.js"\)/g)).toHaveLength(
      2
    );
    expect(text).not.toContain('"../');
  });

  it('modules 底下的檔也算對路徑，匯出的名稱不變', async () => {
    const files = await merged({
      'modules/admin-view.js':
        "export { today } from './admin-view/today.js';\nexport const view = 1;\n",
      'modules/admin-view/today.js':
        "import { text } from '../ui.js';\nexport const today = () => text('今天');\n"
    });
    const text = files.get('modules/admin-view.js');
    expect(text).toContain('from "./ui.js"');
    expect(text).toMatch(/export \{\s*today,\s*view\s*\}/);
  });

  it('先後照匯入順序，和檔案的排列無關；重跑結果相同', async () => {
    const extra = {
      'patient-app.js':
        "import './modules/patient-app/z.js';\nimport './modules/patient-app/a.js';\nglobalThis.order.push('entry');\n",
      [PART]: "globalThis.order.push('notices');\n",
      'modules/patient-app/a.js':
        "import './notices.js';\nglobalThis.order.push('a');\n",
      'modules/patient-app/z.js': "globalThis.order = ['z'];\n"
    };
    const text = (await merged(extra)).get('patient-app.js');
    const at = ["['z']", "push('notices')", "push('a')", "push('entry')"].map(
      (mark) => text.replaceAll('"', "'").indexOf(mark)
    );
    expect(at).not.toContain(-1);
    expect(at).toEqual([...at].sort((a, b) => a - b));

    const reversed = new Map([...publicFiles(extra)].reverse());
    await mergeListedFiles(reversed);
    expect(reversed.get('patient-app.js')).toBe(text);
  });

  it('沒用到的程式照樣保留', async () => {
    const text = (
      await merged({
        [PART]:
          "export const notice = String;\nfunction unused() { return '留著'; }\n"
      })
    ).get('patient-app.js');
    expect(text).toContain('留著');
  });

  it('改小檔，原檔的雜湊檔名跟著變，沒改到的檔不變', async () => {
    const first = plan(await merged()).manifest;
    const second = plan(
      await merged({ [PART]: "export const notice = () => '改過';\n" })
    ).manifest;
    expect(second.get('patient-app.js')).not.toBe(first.get('patient-app.js'));
    expect(second.get('modules/ui.js')).toBe(first.get('modules/ui.js'));
    expect([...second.keys()].sort()).toEqual([...first.keys()].sort());
  });
});

describe('正式建置', () => {
  it('真的會併檔：把一段搬進小檔，出貨的檔名清單不變、小檔不外流', async () => {
    const root = fileURLToPath(new URL('..', import.meta.url));
    const build = async (change = () => {}) => {
      const files = await collectFiles(`${root}apps/web/public`);
      change(files);
      await prepareSources(files, root);
      return plan(files);
    };
    const before = await build();
    const after = await build((files) => {
      files.set('modules/patient-app/probe.js', 'globalThis.__probe = 1;\n');
      files.set(
        'patient-app.js',
        `import './modules/patient-app/probe.js';\n${files.get('patient-app.js')}`
      );
    });
    expect([...after.manifest.keys()].sort()).toEqual(
      [...before.manifest.keys()].sort()
    );
    const text = after.outputs.get(after.manifest.get('patient-app.js'));
    expect(text).toContain('__probe');
    expect(text).not.toContain('modules/patient-app/');
  });
});

describe('會讓線上壞掉的寫法一律擋下', () => {
  it.each([
    [
      '別的檔用到小檔',
      {
        'modules/ui.js': "import { notice } from './patient-app/notices.js';\n"
      },
      'modules/ui.js 用到別的檔的小檔'
    ],
    [
      '別的檔用 import() 載入小檔',
      {
        'modules/ui.js':
          'export const x = import(`./patient-app/notices.js`);\n'
      },
      'modules/ui.js 用到別的檔的小檔'
    ],
    [
      '小檔用到另一個檔的小檔',
      {
        'admin-bootstrap.js': "import './modules/admin-bootstrap/bell.js';\n",
        'modules/admin-bootstrap/bell.js':
          "import '../patient-app/notices.js';\n"
      },
      'admin-bootstrap.js 用到別的檔的小檔'
    ],
    [
      '頁面直接載入小檔',
      {
        'patient.html':
          '<script type="module" src="/modules/patient-app/notices.js"></script>'
      },
      'patient.html 直接載入'
    ],
    [
      '小檔沒有人用',
      { 'modules/patient-app/orphan.js': 'export const lost = 1;\n' },
      'modules/patient-app/orphan.js 沒有被 patient-app.js 用到'
    ],
    [
      '匯入不存在的小檔',
      { [PART]: "export { notice } from './missing.js';\n" },
      'modules/patient-app/missing.js 不存在'
    ],
    [
      '小檔用到才下載',
      {
        [PART]:
          "export const notice = String;\nexport const later = () => import('./later.js');\n",
        'modules/patient-app/later.js': 'export {};\n'
      },
      '併檔後就不是用到才下載'
    ],
    [
      '小檔用 import.meta',
      { [PART]: 'export const notice = () => import.meta.url;\n' },
      '用了 import.meta'
    ],
    [
      '資料夾裡放了程式以外的檔',
      { 'modules/patient-app/notices.css': '.x{}' },
      '不是程式檔'
    ]
  ])('%s', async (_name, extra, message) => {
    await expect(merged(extra)).rejects.toThrow(message);
  });
});
