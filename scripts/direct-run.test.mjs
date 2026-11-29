import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

import { isDirectRun } from './direct-run.mjs';

const base = mkdtempSync(join(tmpdir(), 'direct-run-'));
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('isDirectRun', () => {
  const script = resolve(base, 'a folder', '診所 check.mjs');
  const url = pathToFileURL(script).href;

  it('matches the script Node was started with, whatever its path looks like', () => {
    expect(isDirectRun(url, script)).toBe(true);
    // The old comparison, `file://${argv[1]}`, is false for this path on every
    // host (spaces and non-ASCII need URL escaping; Windows also has "C:\").
    expect(url === `file://${script}`).toBe(false);
  });

  it('resolves a relative argv[1] against the working directory', () => {
    const relative = join('scripts', 'direct-run.mjs');
    expect(isDirectRun(pathToFileURL(resolve(relative)).href, relative)).toBe(
      true
    );
  });

  it('is false for another module, a missing argv[1] and an empty one', () => {
    expect(isDirectRun(url, resolve(base, 'other.mjs'))).toBe(false);
    expect(isDirectRun(url, undefined)).toBe(false);
    expect(isDirectRun(url, '')).toBe(false);
  });

  it('lets the E2E group CLI resolve a relative entry path', () => {
    const cli = join('scripts', 'e2e-groups.mjs');
    const moduleUrl = new URL('./e2e-groups.mjs', import.meta.url).href;
    const run = (entry) =>
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '--eval',
          'process.argv.splice(1, 0, ' +
            JSON.stringify(entry) +
            ', "--files", "ui"); await import(' +
            JSON.stringify(moduleUrl) +
            ');'
        ],
        { encoding: 'utf8' }
      );
    expect(run(cli)).toMatch(/tests\/e2e\/.*\.spec\.ts/);
    expect(run(join('scripts', 'importer.mjs'))).toBe('');
  });

  // A Windows host may require elevated privileges or Developer Mode to create
  // file symlinks. The CI Linux runner exercises the actual Node entrypoint.
  it.skipIf(process.platform === 'win32')(
    'runs the main block via a file symlink, including an escaped path',
    () => {
      const folder = join(base, 'linked folder 診所');
      mkdirSync(folder);
      const helper = new URL('./direct-run.mjs', import.meta.url).href;
      const main = join(folder, 'main.mjs');
      const link = join(folder, 'link with space.mjs');
      writeFileSync(
        main,
        `import { isDirectRun } from '${helper}'; if (isDirectRun(import.meta.url)) console.log('direct');`
      );
      symlinkSync(main, link, 'file');
      expect(isDirectRun(pathToFileURL(main).href, link)).toBe(true);
      const run = (args) =>
        execFileSync(process.execPath, args, { encoding: 'utf8' }).trim();
      expect(run([link])).toBe('direct');
      expect(run(['--preserve-symlinks-main', link])).toBe('direct');

      // Merely importing the symlink must not execute its main block.
      const importer = join(folder, 'importer.mjs');
      writeFileSync(
        importer,
        `import '${pathToFileURL(link).href}'; console.log('imported');`
      );
      expect(run([importer])).toBe('imported');
    }
  );

  it.each([
    'rc-window-preflight.mjs',
    'cp08-matrix-readiness.mjs',
    'cp08-source-evidence.mjs'
  ])('uses safe help without executing on import: %s', (entry) => {
    const cli = join('scripts', entry);
    const moduleUrl = new URL(entry, import.meta.url).href;
    expect(
      execFileSync(process.execPath, [cli, '--help'], { encoding: 'utf8' })
    ).toMatch(/Usage: node scripts\//);
    expect(
      execFileSync(
        process.execPath,
        ['--input-type=module', '--eval', `await import('${moduleUrl}');`],
        { encoding: 'utf8' }
      )
    ).toBe('');
  });

  it
    .skipIf(process.platform === 'win32')
    .each([
      'rc-window-preflight.mjs',
      'cp08-matrix-readiness.mjs',
      'cp08-source-evidence.mjs'
    ])('handles safe help via a symlink: %s', (entry) => {
    const link = join(base, `link ${entry}`);
    symlinkSync(resolve('scripts', entry), link, 'file');
    expect(
      execFileSync(process.execPath, [link, '--help'], { encoding: 'utf8' })
    ).toMatch(/Usage: node scripts\//);
  });

  it('runs the main block only when started directly (real node process)', () => {
    const folder = join(base, 'run folder 診所');
    mkdirSync(folder);
    const helper = new URL('./direct-run.mjs', import.meta.url).href;
    const main = join(folder, 'main.mjs');
    writeFileSync(
      main,
      [
        `import { isDirectRun } from '${helper}';`,
        "export const loaded = 'loaded';",
        "if (isDirectRun(import.meta.url)) console.log('direct');"
      ].join('\n')
    );
    const importer = join(folder, 'importer.mjs');
    writeFileSync(
      importer,
      `import { loaded } from '${pathToFileURL(main).href}'; console.log(loaded);`
    );
    const run = (file) =>
      execFileSync(process.execPath, [file], { encoding: 'utf8' }).trim();
    expect(run(main)).toBe('direct');
    expect(run(importer)).toBe('loaded');
  });
});
