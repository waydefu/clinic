import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import process from 'node:process';

import { checkCollections } from './population-checks/collections.mjs';
import { checkEndpoints } from './population-checks/endpoints.mjs';
import { checkRoleLiterals } from './population-checks/role-literals.mjs';

// 母體檢查：不是檢查某一個檔案寫得對不對，而是檢查「每一個」該被檢查的東西
// 都被檢查了——每個端點都接了輸入／輸出契約、每個角色字串都出自單一來源、
// 每個 Firestore collection 都登記了讀進來時用什麼檢查。
// 掃到 0 個端點、collection 或檔案算失敗，避免檢查空轉卻亮綠燈。
// 規則與例外清單：scripts/population-checks/*.json；說明見
// docs/governance/safety-floor-map.md。

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const SKIP_DIRS = new Set(['node_modules', 'dist', 'vendor', '.git']);
const TEST_FILE = /\.(test|spec)\.|\.d\.[mc]?ts$/;
const CODE_FILE = /\.[mc]?[jt]sx?$/;

async function walk(directory, accept) {
  const found = [];
  for (const entry of await readdir(join(root, directory), {
    withFileTypes: true
  })) {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) found.push(...(await walk(path, accept)));
    } else if (accept(path)) {
      found.push({ path, content: await readFile(join(root, path), 'utf8') });
    }
  }
  return found;
}

const readJson = async (path) =>
  JSON.parse(await readFile(join(root, path), 'utf8'));

async function loadRoles() {
  const compiled = join(root, 'packages/domain/dist/roles.js');
  if (!existsSync(compiled)) {
    console.error(
      'Population check needs the compiled domain package; run `pnpm check:types` first.'
    );
    process.exit(1);
  }
  const module = await import(pathToFileURL(compiled).href);
  const roles = new Set();
  for (const value of Object.values(module))
    if (Array.isArray(value))
      for (const item of value) if (typeof item === 'string') roles.add(item);
  return roles;
}

async function main() {
  const failures = [];
  const apiFiles = await walk(
    'apps/api/src',
    (path) => path.endsWith('.ts') && !TEST_FILE.test(path)
  );
  const endpoints = checkEndpoints({
    files: apiFiles,
    inventory: await readJson('apps/api/unrouted-inventory.json'),
    exceptions: await readJson(
      'scripts/population-checks/endpoint-exceptions.json'
    )
  });
  if (endpoints.endpoints === 0)
    failures.push({
      at: 'apps/api/src',
      rule: 'empty-scan',
      fix: '沒有掃到任何端點；掃描路徑或裝飾器辨識壞了。'
    });
  failures.push(...endpoints.violations);

  const sources = [];
  for (const directory of ['apps', 'packages', 'scripts'])
    sources.push(
      ...(await walk(
        directory,
        (path) =>
          CODE_FILE.test(path) &&
          !TEST_FILE.test(path) &&
          path !== 'packages/domain/src/roles.ts'
      ))
    );
  const literals = checkRoleLiterals({
    files: sources,
    allowlist: await readJson(
      'scripts/population-checks/role-literal-allowlist.json'
    ),
    roles: await loadRoles()
  });
  if (literals.files === 0)
    failures.push({
      at: 'apps packages scripts',
      rule: 'empty-scan',
      fix: '沒有掃到任何來源檔；掃描路徑壞了。'
    });
  failures.push(...literals.violations);

  const collections = checkCollections({
    files: sources,
    registry: await readJson(
      'scripts/population-checks/collection-registry.json'
    )
  });
  failures.push(...collections.violations);

  if (failures.length > 0) {
    console.error('Population check failed:');
    for (const { at, rule, fix } of failures)
      console.error(`- ${at} [${rule}] ${fix}`);
    process.exitCode = 1;
    return;
  }
  console.log(
    `Population check passed: ${endpoints.endpoints} endpoints in ${endpoints.controllers} controllers (${endpoints.exceptionsUsed} exceptions); ${literals.total} role literals in ${literals.allowlisted} allowlisted files (${literals.files} files scanned); ${collections.collections} Firestore collections (${collections.exceptions} exceptions).`
  );
}

await main();
