import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * True when `moduleUrl` (pass `import.meta.url`) is the script Node was started
 * with. Comparing against `file://${argv[1]}` fails for every Windows path
 * (backslashes, drive letter) and for any path that needs URL escaping, so the
 * script's main block never ran there (E2-05).
 */
export function isDirectRun(moduleUrl, argv1 = process.argv[1]) {
  if (typeof argv1 !== 'string' || argv1 === '') return false;
  const entry = resolve(argv1);
  // Node normally dereferences the main script's symlink for import.meta.url
  // but retains the invoked path in argv[1]. Preserve the literal match too,
  // including --preserve-symlinks-main and synthetic path-only unit fixtures.
  if (moduleUrl === pathToFileURL(entry).href) return true;
  try {
    return moduleUrl === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}
