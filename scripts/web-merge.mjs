import { posix } from 'node:path';

// 原始碼分成小檔、發布時併回一個檔（PUBLISH-MERGE-2026-12-25）。
//
// 2026-07-26 決定出貨的檔要能逐檔對回原始碼，所以網頁不打包；這裡是它唯一的例外，
// 只限下面三個檔。名單只寫在這裡，要加檔必須先在決策登記簿另立條目。
//
// 每個檔的小檔放在自己的資料夾，只有它自己能用，也只跟著它出貨。
export const MERGED_FILES = Object.freeze({
  'admin-bootstrap.js': 'modules/admin-bootstrap/',
  'modules/admin-view.js': 'modules/admin-view/',
  'patient-app.js': 'modules/patient-app/'
});

const RELATIVE_JS =
  /(?:\bfrom\s*|\bimport\s*(?:\(\s*)?)(['"`])(\.[^'"`]+\.js)\1/g;

const fail = (message) => {
  throw new Error(`併檔失敗：${message}`);
};

function resolveFrom(importer, specifier) {
  return posix.normalize(posix.join(posix.dirname(importer), specifier));
}

function partsOf(files, folder) {
  return [...files.keys()].filter(
    (path) => path.startsWith(folder) && path.endsWith('.js')
  );
}

/** 這個路徑是不是名單上某個檔的小檔。 */
export function isPart(path) {
  return Object.values(MERGED_FILES).some((folder) => path.startsWith(folder));
}

/** 從匯入關係找一圈繞回自己的路，沒有就是 undefined。 */
function findCycle(inputs, path, trail = []) {
  if (trail.includes(path)) return [...trail.slice(trail.indexOf(path)), path];
  for (const next of inputs[path]?.imports ?? []) {
    const cycle = next.external
      ? undefined
      : findCycle(inputs, next.path, [...trail, path]);
    if (cycle !== undefined) return cycle;
  }
  return undefined;
}

/**
 * 小檔載入時會做的事，沒有就是空字串。把小檔當成沒人要用來打包，esbuild 會拿掉所有
 * 純宣告，留下的就是載入時真的會執行的。
 *
 * 確定只是讀取、先後不影響結果的呼叫，在前面標 `@__PURE__` 就放行。
 */
async function loadTimeWork(build, contents) {
  const result = await build({
    stdin: { contents: "import 'part';" },
    bundle: true,
    format: 'esm',
    target: 'es2022',
    charset: 'utf8',
    write: false,
    logLevel: 'silent',
    plugins: [
      {
        name: 'one-part',
        setup(plugin) {
          plugin.onResolve({ filter: /.*/ }, ({ path, namespace }) =>
            namespace === 'part'
              ? { path, external: true, sideEffects: false }
              : { path, namespace: 'part' }
          );
          plugin.onLoad({ filter: /.*/, namespace: 'part' }, () => ({
            contents,
            loader: 'js'
          }));
        }
      }
    ]
  });
  return result.outputFiles[0].text.replace(/^\s*\/\/.*$/gm, '').trim();
}

/**
 * 把一個檔和它的小檔併成一段程式。只併自己資料夾裡的檔，其他匯入照原樣留著。
 *
 * 小檔排在用到它的檔前面，彼此照匯入的先後；不看檔案系統的排列，所以同樣的原始碼
 * 每次結果都一樣。
 *
 * 執行的先後和瀏覽器直接載入**不完全相同**：併成一個檔後，留在外面的匯入一律先執行，
 * 才輪到小檔和原檔。例如小檔排在 `ui.js` 前面匯入，直接載入是小檔、`ui.js`、原檔，
 * 併檔後是 `ui.js`、小檔、原檔。所以小檔載入時不可以做事，只能宣告；要做的事寫成
 * 函式，由原檔在原來的位置呼叫，兩邊的結果才會一樣。
 *
 * @param {Map<string, string | Uint8Array>} files public 底下的檔案
 * @param {string} entry 要併的檔
 */
export async function mergeFile(files, entry) {
  if (!Object.hasOwn(MERGED_FILES, entry))
    fail(`${entry} 不在可以併檔的名單（scripts/web-merge.mjs）。`);
  if (!files.has(entry)) fail(`找不到 ${entry}。`);
  const folder = MERGED_FILES[entry];
  const { build } = await import('esbuild');
  const used = new Set();
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    charset: 'utf8',
    write: false,
    // 只搬位置：沒用到的程式也照樣出貨，和不併檔時一致。
    treeShaking: false,
    logLevel: 'silent',
    metafile: true,
    plugins: [
      {
        name: 'own-parts-only',
        setup(plugin) {
          plugin.onResolve({ filter: /.*/ }, ({ path, importer, kind }) => {
            // 不用收到的 path：執行的資料夾剛好有同名檔時，esbuild 會在前面加 `./`。
            if (kind === 'entry-point')
              return { path: entry, namespace: 'public' };
            const target = resolveFrom(importer, path);
            if (target !== entry && !target.startsWith(folder)) {
              const relative = posix.relative(posix.dirname(entry), target);
              return {
                path: relative.startsWith('.') ? relative : `./${relative}`,
                external: true
              };
            }
            if (kind === 'dynamic-import')
              fail(
                `${importer} 用 import() 載入 ${target}，併檔後就不是用到才下載。`
              );
            if (!files.has(target))
              fail(`${importer} 匯入的 ${target} 不存在。`);
            return { path: target, namespace: 'public' };
          });
          plugin.onLoad({ filter: /.*/, namespace: 'public' }, ({ path }) => {
            used.add(path);
            const contents = String(files.get(path));
            // 併檔後網址會變成原檔的網址，和直接載入時不同。
            if (path !== entry && /\bimport\s*\.\s*meta\b/.test(contents))
              fail(`${path} 用了 import.meta。`);
            return { contents, loader: 'js' };
          });
        }
      }
    ]
  }).catch((error) => {
    throw new Error(
      error.errors?.map(({ text }) => text).join('\n') || error.message,
      { cause: error }
    );
  });
  // 例如小檔忘了 export：esbuild 只警告，名稱會變成 undefined 照樣出貨。
  if (result.warnings.length > 0)
    fail(result.warnings.map(({ text }) => text).join('\n'));
  // 併檔會把頂層的 const 改成 var。繞一圈匯入時，載入當下拿到還沒算好的值，直接載入
  // 會報錯，併檔後卻是 undefined。
  const { inputs } = result.metafile;
  const cycle = findCycle(inputs, `public:${entry}`);
  if (cycle !== undefined)
    fail(
      `匯入繞了一圈：${cycle.join(' → ').replaceAll('public:', '')}。小檔不能匯入原檔，` +
        '共用的值用參數傳，或放到另一個小檔。'
    );
  for (const path of used) {
    if (path === entry) continue;
    const work = await loadTimeWork(build, String(files.get(path)));
    if (work !== '')
      fail(`${path} 載入時就會做事，要寫成函式由 ${entry} 呼叫：\n${work}`);
  }
  const orphan = partsOf(files, folder).find((path) => !used.has(path));
  if (orphan !== undefined) fail(`${orphan} 沒有被 ${entry} 用到，不會出貨。`);
  return result.outputFiles[0].text;
}

/**
 * 把名單上的檔併回一個，並從檔案集合拿掉小檔，就地改寫。沒有小檔的檔一個字都不動。
 * 在壓縮與內容雜湊之前執行，所以改了小檔，出貨的檔名也會跟著變。
 */
export async function mergeListedFiles(files) {
  const merged = new Map();
  for (const [entry, folder] of Object.entries(MERGED_FILES)) {
    if (!files.has(entry)) fail(`名單上的 ${entry} 不存在。`);
    if (partsOf(files, folder).length > 0)
      merged.set(entry, await mergeFile(files, entry));
  }
  for (const folder of Object.values(MERGED_FILES))
    for (const path of [...files.keys()])
      if (path.startsWith(folder)) {
        if (!path.endsWith('.js')) fail(`${path} 不是程式檔，不能放在這裡。`);
        files.delete(path);
      }
  for (const [entry, text] of merged) files.set(entry, text);

  // 小檔不會單獨出貨，別的檔用到它，上線就是 404。
  for (const [path, content] of files) {
    if (path.endsWith('.js')) {
      for (const [, , specifier] of String(content).matchAll(RELATIVE_JS)) {
        const target = resolveFrom(path, specifier);
        if (isPart(target)) fail(`${path} 用到別的檔的小檔 ${target}。`);
      }
    } else if (path.endsWith('.html')) {
      const folder = Object.values(MERGED_FILES).find((name) =>
        String(content).includes(name)
      );
      if (folder !== undefined) fail(`${path} 直接載入 ${folder} 的小檔。`);
    }
  }
}
