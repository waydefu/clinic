import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const scanFault = vi.hoisted(() => ({
  mode: undefined,
  hits: 0,
  lateReads: 0,
  lateScans: 0,
  // 測試用的假檔案：路徑結尾 → 內容。只存在記憶體，不會被執行。
  sources: new Map()
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    async readFile(path, ...options) {
      if (scanFault.hits > 0) scanFault.lateReads += 1;
      const normalized = String(path).replaceAll('\\', '/');
      if (
        scanFault.mode === 'READ_EIO' &&
        scanFault.hits === 0 &&
        normalized.endsWith('/apps/api/src/main.ts')
      ) {
        scanFault.hits += 1;
        throw Object.assign(
          new Error('Synthetic reachable-source read failure'),
          { code: 'EIO' }
        );
      }
      for (const [suffix, source] of scanFault.sources)
        if (normalized.endsWith(suffix)) return source;
      return actual.readFile(path, ...options);
    },
    async readdir(path, options) {
      if (scanFault.hits > 0) scanFault.lateScans += 1;
      const normalized = String(path).replaceAll('\\', '/');
      if (
        scanFault.mode &&
        normalized.endsWith('/__synthetic_unreadable_arch__')
      ) {
        scanFault.hits += 1;
        throw Object.assign(new Error('Synthetic scan failure'), {
          code: scanFault.mode
        });
      }
      if (
        scanFault.mode === 'ENOENT' &&
        normalized.endsWith('/packages/contracts/src')
      ) {
        scanFault.hits += 1;
        throw Object.assign(new Error('Synthetic missing required directory'), {
          code: 'ENOENT'
        });
      }
      const entries = await actual.readdir(path, options);
      if (
        ['EACCES', 'EIO'].includes(scanFault.mode) &&
        normalized.endsWith('/packages/domain/src')
      ) {
        return [
          ...entries,
          { name: '__synthetic_unreadable_arch__', isDirectory: () => true }
        ];
      }
      for (const suffix of scanFault.sources.keys()) {
        const [, directory, name] = /^(.*)\/([^/]+)$/.exec(suffix);
        if (
          normalized.endsWith(directory) &&
          !entries.some((entry) => entry.name === name)
        )
          entries.push({ name, isDirectory: () => false });
      }
      return entries;
    }
  };
});

let originalExitCode;
beforeEach(() => {
  originalExitCode = process.exitCode;
  process.exitCode = undefined;
  scanFault.mode = undefined;
  scanFault.hits = 0;
  scanFault.lateReads = 0;
  scanFault.lateScans = 0;
  scanFault.sources.clear();
  vi.resetModules();
});
afterEach(() => {
  process.exitCode = originalExitCode;
  scanFault.mode = undefined;
  vi.restoreAllMocks();
});

describe('architecture CLI required-source scan failures', () => {
  it.each(['ENOENT', 'EACCES', 'EIO'])(
    'does not declare PASS after a synthetic %s scan failure',
    async (code) => {
      scanFault.mode = code;
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const output = vi.spyOn(console, 'log').mockImplementation(() => {});
      // Import only the trusted repository gate. The fake directory
      // entries are in-memory fs metadata, never source to be executed.
      await import('./check-architecture.mjs');
      expect(scanFault.hits).toBeGreaterThan(0);
      expect(process.exitCode).toBe(1);
      expect(errors.mock.calls.flat().join('\n')).toMatch(/scan-failure/i);
      expect(output.mock.calls.flat().join('\n')).not.toMatch(
        /Architecture check passed/
      );
      expect(scanFault.lateReads).toBe(0);
      expect(scanFault.lateScans).toBe(0);
    }
  );

  it('reports a reachable-module read error as a scan failure, not evidence of missing routes', async () => {
    scanFault.mode = 'READ_EIO';
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    await import('./check-architecture.mjs');
    expect(scanFault.hits).toBe(1);
    expect(process.exitCode).toBe(1);
    expect(errors.mock.calls.flat().join('\n')).toMatch(/scan-failure/i);
    expect(output.mock.calls.flat().join('\n')).not.toMatch(
      /Architecture check passed/
    );
    expect(scanFault.lateReads).toBe(0);
    expect(scanFault.lateScans).toBe(0);
  });

  it('keeps the normal trusted source tree passing', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    await import('./check-architecture.mjs');
    expect(scanFault.hits).toBe(0);
    expect(process.exitCode).not.toBe(1);
    expect(errors).not.toHaveBeenCalled();
    expect(output.mock.calls.flat().join('\n')).toMatch(
      /Architecture check passed/
    );
  });
});

async function run(sources) {
  for (const [suffix, source] of Object.entries(sources))
    scanFault.sources.set(suffix, source);
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  await import('./check-architecture.mjs');
  return errors.mock.calls.flat().join('\n');
}

describe('architecture CLI Firestore openings', () => {
  const source =
    "import { getFirestore } from 'firebase-admin/firestore';\nexport const db = getFirestore();";

  it.each([
    // 已接上路由的 API 檔案，不是新增的：新檔案會先被未接線規則擋下。
    '/apps/api/src/firestore/api-safety.module.ts',
    '/apps/worker/src/__synthetic_opening__.ts',
    '/scripts/__synthetic_opening__.mjs'
  ])('fails on %s opening Firestore itself', async (path) => {
    const errors = await run({ [path]: source });
    expect(process.exitCode).toBe(1);
    expect(errors).toContain(`[firestore-database] ${path.slice(1)}:2`);
  });

  it('leaves the tests, which open emulators of their own, alone', async () => {
    const errors = await run({
      '/apps/worker/src/__synthetic_opening__.test.ts': source
    });
    expect(errors).toBe('');
    expect(process.exitCode).not.toBe(1);
  });
});

// 規則 3 走完整支 gate，不是只測比對函式：掃描範圍漏掉一個目錄、或規則和 domain
// 對不上，比對函式的單元測試都看不出來。
describe('architecture CLI duplicated domain rules', () => {
  it.each([
    [
      '/apps/web/public/modules/__synthetic_copy__.js',
      String.raw`export const ok = (v) => /^--\d{2}-\d{2}$/.test(v);`
    ],
    [
      '/apps/web/src/__synthetic_copy__.js',
      "export const day = { timeZone: 'Asia/Taipei' };"
    ]
  ])('fails on a rule rewritten in %s', async (path, source) => {
    const errors = await run({ [path]: source });
    expect(process.exitCode).toBe(1);
    expect(errors).toContain(`[duplicated-rule] ${path.slice(1)}`);
  });

  it('does not scan test files in apps/web/src', async () => {
    const errors = await run({
      '/apps/web/src/__synthetic_copy__.test.js':
        "export const day = { timeZone: 'Asia/Taipei' };"
    });
    expect(errors).toBe('');
    expect(process.exitCode).not.toBe(1);
  });

  it('fails when the domain no longer has the rule the gate looks for', async () => {
    const path = '/packages/domain/src/patient-identity.ts';
    const { readFile } = await vi.importActual('node:fs/promises');
    const source = await readFile(
      new URL(`..${path}`, import.meta.url),
      'utf8'
    );
    const errors = await run({
      [path]: source.replaceAll('MONTH_DAY_PATTERN', 'RENAMED_PATTERN')
    });
    expect(process.exitCode).toBe(1);
    expect(errors).toContain('MONTH_DAY_PATTERN');
  });
});
