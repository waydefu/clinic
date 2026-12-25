import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { afterEach, describe, expect, it } from 'vitest';

import { collectFiles, prepareSources } from './build-web.mjs';
import { planHashedBuild } from './web-build-planner.mjs';
import {
  MERGED_FILES,
  isPart,
  mergeFile,
  mergeListedFiles,
  sourceWithParts,
  withParts
} from './web-merge.mjs';

const PART = 'modules/patient-app/notices.js';
/** 三個檔都在，只有預約頁分了小檔。 */
const publicFiles = (extra = {}) =>
  new Map(
    Object.entries({
      'admin-bootstrap.js': "import './modules/admin-view.js';\n",
      'modules/admin-view.js': 'export const view = 1;\n',
      'modules/ui.js': 'export const text = (value) => String(value);\n',
      'patient-app.js': [
        "import { notice } from './modules/patient-app/notices.js';",
        "import { text } from './modules/ui.js';",
        "document.title = text(notice('entry'));",
        "export const lazy = () => import('./modules/admin-view.js');",
        ''
      ].join('\n'),
      [PART]: [
        "import { text } from '../ui.js';",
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
const roots = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
const write = (root, files) => {
  for (const [path, content] of files) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
};
const tempRoot = (files) => {
  const root = mkdtempSync(join(tmpdir(), 'web-merge-'));
  roots.push(root);
  write(root, Object.entries(files));
  return root;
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

  it('小檔照匯入順序排在前面，和檔案的排列無關；重跑結果相同', async () => {
    const extra = {
      'patient-app.js':
        "import { z } from './modules/patient-app/z.js';\nimport { a } from './modules/patient-app/a.js';\ndocument.title = z + a + '原檔';\n",
      [PART]: "export const notice = '訊息';\n",
      'modules/patient-app/a.js':
        "import { notice } from './notices.js';\nexport const a = notice;\nexport const mark = '甲';\n",
      'modules/patient-app/z.js': "export const z = '最先';\n"
    };
    const text = (await merged(extra)).get('patient-app.js');
    const at = ['最先', '訊息', '甲', '原檔'].map((mark) => text.indexOf(mark));
    expect(at).not.toContain(-1);
    expect(at).toEqual([...at].sort((a, b) => a - b));

    const reversed = new Map([...publicFiles(extra)].reverse());
    await mergeListedFiles(reversed);
    expect(reversed.get('patient-app.js')).toBe(text);
  });

  it('含外部匯入時，真的執行一次：直接載入和併檔後做的事先後相同', async () => {
    const log = (name) =>
      `(globalThis.order ??= []).push('${name}');\nexport const ${name} = 1;\n`;
    const extra = {
      'modules/ui.js': log('ui'),
      'modules/admin-view.js': log('view'),
      'patient-app.js': [
        "import { start } from './modules/patient-app/notices.js';",
        "import { ui } from './modules/ui.js';",
        "globalThis.order.push('entry' + ui);",
        'start();',
        'console.log(globalThis.order.join());',
        ''
      ].join('\n'),
      [PART]:
        "import { view } from '../admin-view.js';\nexport const start = () => globalThis.order.push('part' + view);\n"
    };
    const run = (files) => {
      const root = tempRoot({ 'package.json': '{"type":"module"}' });
      write(root, files);
      const child = spawnSync(
        process.execPath,
        [join(root, 'patient-app.js')],
        {
          encoding: 'utf8',
          timeout: 15000
        }
      );
      expect(child.stderr).toBe('');
      return child.stdout.trim();
    };
    const direct = run(publicFiles(extra));
    expect(direct).toBe('view,ui,entry1,part1');
    expect(run(await merged(extra))).toBe(direct);
  });

  it('在哪個資料夾執行都一樣，就算那裡有同名的檔', async () => {
    const root = tempRoot({ 'patient-app.js': 'export {};\n' });
    const script = `
      const { mergeFile } = await import(${JSON.stringify(new URL('./web-merge.mjs', import.meta.url).href)});
      const files = new Map(${JSON.stringify([...publicFiles()])});
      process.stdout.write(await mergeFile(files, 'patient-app.js'));
    `;
    const child = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', script],
      { cwd: root, encoding: 'utf8', timeout: 15000 }
    );
    expect(child.stderr).toBe('');
    expect(child.stdout).toBe((await merged()).get('patient-app.js'));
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
    const probe = (name) => `併檔探針-${name}`;
    const after = await build((files) => {
      for (const [entry, folder] of Object.entries(MERGED_FILES)) {
        files.set(
          `${folder}probe.js`,
          `export const probe = () => '${probe(entry)}';\n`
        );
        const from = entry.startsWith('modules/') ? folder.slice(8) : folder;
        files.set(
          entry,
          `import { probe } from './${from}probe.js';\nglobalThis.__probe = probe;\n${files.get(entry)}`
        );
      }
    });
    expect([...after.manifest.keys()].sort()).toEqual(
      [...before.manifest.keys()].sort()
    );
    for (const [entry, folder] of Object.entries(MERGED_FILES)) {
      const text = after.outputs.get(after.manifest.get(entry));
      expect(text).toContain(probe(entry));
      expect(text).not.toContain(folder);
    }
  });

  it('日曆審核打包時用到小檔就停，間接用到也一樣', async () => {
    const calendar = (specifier) =>
      tempRoot({
        'apps/web/src/calendar-pilot-entry.js': `import { x } from '${specifier}';\nconsole.log(x);\n`,
        'apps/web/public/modules/admin-view/today.js': 'export const x = 1;\n',
        'apps/web/public/modules/admin-view.js':
          "export { x } from './admin-view/today.js';\n",
        'apps/web/public/modules/ui.js': 'export const x = 1;\n'
      });
    const public_ = '../public/modules';
    for (const specifier of ['admin-view/today.js', 'admin-view.js'])
      await expect(
        prepareSources(publicFiles(), calendar(`${public_}/${specifier}`))
      ).rejects.toThrow('日曆審核用到');
    await prepareSources(publicFiles(), calendar(`${public_}/ui.js`));
  });
});

describe('檢查要連小檔一起看', () => {
  it('列出原檔和資料夾裡每一個小檔，全文也都在', () => {
    const root = tempRoot({
      'apps/web/public/patient-app.js': '// 原檔\n',
      'apps/web/public/modules/patient-app/notices.js': '// 訊息\n',
      'apps/web/public/modules/patient-app/deep/form.js': '// 表單\n',
      'apps/web/public/modules/admin-view.js': '// 清單\n'
    });
    expect(withParts('patient-app.js', root)).toEqual([
      'apps/web/public/patient-app.js',
      'apps/web/public/modules/patient-app/deep/form.js',
      'apps/web/public/modules/patient-app/notices.js'
    ]);
    for (const text of ['// 原檔', '// 訊息', '// 表單'])
      expect(sourceWithParts('patient-app.js', root)).toContain(text);
    expect(withParts('modules/admin-view.js', root)).toEqual([
      'apps/web/public/modules/admin-view.js'
    ]);
    expect(() => withParts('store.js', root)).toThrow('不在名單上');
  });
});

describe('Trusted Types 的檔最先執行', () => {
  const files = new Map(
    Object.keys(MERGED_FILES)
      .flatMap((entry) => withParts(entry))
      .map((path) => [
        path.replace('apps/web/public/', ''),
        readFileSync(path, 'utf8')
      ])
  );
  /** 直接載入時，第一個碰到的「不是小檔」的檔；沒有匯入的小檔跳過。 */
  const firstOutside = (path) => {
    for (const [, target] of files
      .get(path)
      .matchAll(
        /^(?:import\s*|(?:import|export)\b[^;='"]*?\bfrom\s*)['"](\.[^'"]+)['"]/gm
      )) {
      const next = join(dirname(path), target);
      const found = isPart(next) ? firstOutside(next) : next;
      if (found !== undefined) return found;
    }
    return undefined;
  };

  it.each(['admin-bootstrap.js', 'patient-app.js'])(
    '%s 直接載入和併檔後都是',
    async (entry) => {
      expect(firstOutside(entry)).toBe('modules/trusted-html.js');
      const [, first] = /\bfrom "([^"]+)"/.exec(await mergeFile(files, entry));
      expect(first).toBe('./modules/trusted-html.js');
    }
  );
});

describe('會讓線上壞掉的寫法一律擋下', () => {
  it.each([
    [
      '別的檔用到小檔',
      {
        'modules/other.js':
          "import { notice } from './patient-app/notices.js';\n"
      },
      'modules/other.js 用到別的檔的小檔'
    ],
    [
      '別的檔用 import() 載入小檔',
      {
        'modules/other.js':
          'export const x = import(`./patient-app/notices.js`);\n'
      },
      'modules/other.js 用到別的檔的小檔'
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
      '小檔匯回原檔，載入時就用到原檔的值',
      {
        'patient-app.js':
          "import { twice } from './modules/patient-app/notices.js';\nexport const base = 2;\ndocument.title = twice;\n",
        [PART]:
          "import { base } from '../../patient-app.js';\nexport const twice = base * 2;\n"
      },
      'patient-app.js → modules/patient-app/notices.js → patient-app.js'
    ],
    [
      '兩個小檔互相匯入',
      {
        [PART]: "import { a } from './a.js';\nexport const notice = () => a;\n",
        'modules/patient-app/a.js':
          "import { notice } from './notices.js';\nexport const a = notice;\n"
      },
      '匯入繞了一圈'
    ],
    [
      '小檔忘了 export',
      { [PART]: 'function notice(value) { return value; }\n' },
      'modules/patient-app/notices.js 沒有 import 也沒有 export'
    ],
    [
      '小檔忘了 export，原檔用預設匯入',
      {
        'patient-app.js':
          "import notice from './modules/patient-app/notices.js';\ndocument.title = notice;\n",
        [PART]: "const notice = '訊息';\n"
      },
      'modules/patient-app/notices.js 沒有 import 也沒有 export'
    ],
    [
      '打包時有警告',
      {
        [PART]:
          "export const notice = (value) => typeof value === 'strin' && value;\n"
      },
      'will never evaluate to "strin"'
    ],
    [
      '小檔經過不併的檔繞回原檔',
      {
        'modules/ui.js':
          "import { base } from './middle.js';\nexport const text = (value) => value + base;\n",
        'modules/middle.js':
          "import { base } from '../patient-app.js';\nexport { base };\n",
        'patient-app.js':
          "import { notice } from './modules/patient-app/notices.js';\nexport const base = 2;\ndocument.title = notice(1);\n",
        [PART]:
          "import { text } from '../ui.js';\nexport const notice = (value) => text(value);\n"
      },
      'patient-app.js → modules/patient-app/notices.js → modules/ui.js → modules/middle.js → patient-app.js'
    ],
    [
      '原檔先匯入別的檔才匯入小檔',
      {
        'patient-app.js':
          "import { text } from './modules/ui.js';\nimport { notice } from './modules/patient-app/notices.js';\ndocument.title = text(notice(1));\n"
      },
      'patient-app.js 先匯入 modules/ui.js 才匯入小檔 modules/patient-app/notices.js'
    ],
    [
      '小檔先匯入別的檔才匯入另一個小檔',
      {
        [PART]:
          "import { text } from '../ui.js';\nimport { a } from './a.js';\nexport const notice = () => text(a);\n",
        'modules/patient-app/a.js': 'export const a = 1;\n'
      },
      'modules/patient-app/notices.js 先匯入 modules/ui.js 才匯入小檔 modules/patient-app/a.js'
    ],
    [
      '小檔載入時就掛事件',
      {
        [PART]:
          "export const notice = String;\naddEventListener('click', notice);\n"
      },
      'modules/patient-app/notices.js 載入時就會做事'
    ],
    [
      '小檔載入時就讀別的檔的值',
      {
        [PART]:
          "import { text } from '../ui.js';\nexport const notice = text;\nexport const label = text('甲');\n"
      },
      'var label = text("甲")'
    ],
    [
      '資料夾裡放了程式以外的檔',
      { 'modules/patient-app/notices.css': '.x{}' },
      '不是程式檔'
    ]
  ])('%s', async (_name, extra, message) => {
    await expect(merged(extra)).rejects.toThrow(message);
  });

  it('只宣告的寫法、標明只是讀取的呼叫都放行', async () => {
    const files = await merged({
      [PART]: [
        "import { text } from '../ui.js';",
        'export const POLL = /* @__PURE__ */ (() => 60 * 1000)();',
        "const PLACE = '診所';",
        'export const title = /* @__PURE__ */ (() => `${PLACE}公告`)();',
        'let count = 0;',
        "export const labels = { a: '甲', list: ['乙'], seen: new Set() };",
        "export const wide = /* @__PURE__ */ matchMedia('(width > 1px)');",
        'export const table = /* @__PURE__ */ (() => Object.freeze([...labels.list, text.name]))();',
        'export const notice = (value) => text(value) + (count += 1);',
        ''
      ].join('\n')
    });
    expect(files.get('patient-app.js')).toContain('matchMedia');

    await merged({
      [PART]:
        "const PLACE = '診所';\nexport const POLL = 60 * 1000;\nexport const notice = `${PLACE}公告`;\n"
    });
  });

  it('擋下組合常數的寫法時，說明可行的寫法', async () => {
    for (const value of [
      '[...text.name]',
      'Object.freeze({ a: 1 })',
      '`${text.name}公告`',
      '60 * 1000'
    ])
      await expect(
        merged({
          [PART]: `import { text } from '../ui.js';\nexport const notice = () => text;\nexport const table = ${value};\n`
        })
      ).rejects.toThrow('/* @__PURE__ */ (() => 原本的值)()');
  });

  it('用到才下載的檔再匯入原檔，不算繞一圈', async () => {
    await merged({
      'modules/admin-view.js':
        "import { base } from '../patient-app.js';\nexport const view = base;\n",
      'patient-app.js':
        "import { more } from './modules/patient-app/notices.js';\nexport const base = 2;\nmore();\n"
    });
  });

  it('三個原檔和它們的小檔，載入時先用後宣告都算錯', async () => {
    const eslint = new ESLint({
      cwd: fileURLToPath(new URL('..', import.meta.url))
    });
    const rule = async (path, text) => {
      const [{ messages }] = await eslint.lintText(text, {
        filePath: `apps/web/public/${path}`
      });
      return messages.filter(({ ruleId }) => ruleId === 'no-use-before-define')
        .length;
    };
    const early = 'export const twice = base * 2;\nexport const base = 2;\n';
    const later = 'export const twice = () => base * 2;\nconst base = 2;\n';
    for (const [entry, folder] of Object.entries(MERGED_FILES))
      for (const path of [entry, `${folder}part.js`]) {
        expect(await rule(path, early), path).toBe(1);
        expect(await rule(path, later), path).toBe(0);
      }
    expect(await rule('modules/ui.js', early)).toBe(0);
  });
});
