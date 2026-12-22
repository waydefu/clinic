import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

import { inspectContent, inspectPath } from './check-tracked-secrets.mjs';
import { isDirectRun } from './direct-run.mjs';

// What `firebase deploy --only hosting` would upload is the built `public`
// directory, not what Git tracks: a key file dropped under apps/web/public is
// ignored by `.gitignore` (so `check-tracked-secrets` never sees it) and is
// still copied into apps/web/dist and published. This scans the whole public
// directory — the Hosting `ignore` globs are deliberately not applied, so the
// scan is a superset of the upload — with the same path and content rules as
// `check-tracked-secrets.mjs`. It prints paths and finding kinds only, never
// file contents. Window step, not a CI gate: run it after the build and
// before handing the owner the Hosting deploy command.

export const DEFAULT_HOSTING_CONFIG = 'firebase.isolated-api-preview.json';
export const PAYLOAD_USAGE =
  'Usage: node scripts/check-hosting-payload.mjs [--config <firebase config>]';

export function hostingPublicDir(config) {
  const hosting = Array.isArray(config?.hosting)
    ? config.hosting
    : [config?.hosting];
  const dirs = [
    ...new Set(
      hosting
        .map((entry) => entry?.public)
        .filter((dir) => typeof dir === 'string' && dir !== '')
    )
  ];
  if (dirs.length !== 1) {
    throw new Error(
      `Expected exactly one hosting public directory, found ${dirs.length}.`
    );
  }
  return dirs[0];
}

/**
 * @param files Paths relative to the public directory, `/`-separated.
 * @param readSource (path) => string. Called only for files whose path is not
 *   already a finding.
 */
export function scanHostingPayload({ files, readSource }) {
  const findings = [];
  for (const file of files) {
    const pathFinding = inspectPath(file);
    if (pathFinding !== null) {
      findings.push(pathFinding);
      continue;
    }
    let source;
    try {
      source = readSource(file);
    } catch {
      findings.push(`${file}: unreadable, scan incomplete`);
      continue;
    }
    findings.push(...inspectContent(file, source));
  }
  return { scanned: files.length, findings };
}

/**
 * Lists every file under `root`, following symlinks the way the Firebase CLI
 * upload does. An entry that cannot be read (a dangling link, a permission
 * error) is pushed onto `unreadable` instead of crashing the scan.
 */
export function listFiles(root, unreadable = []) {
  const out = [];
  const seen = new Set();
  const walk = (relative) => {
    const absolute = path.join(root, relative);
    let real;
    try {
      real = realpathSync(absolute);
    } catch {
      unreadable.push(relative);
      return;
    }
    if (seen.has(real)) return;
    seen.add(real);
    let entries;
    try {
      entries = readdirSync(absolute);
    } catch {
      unreadable.push(relative);
      return;
    }
    for (const name of entries) {
      const child = relative === '' ? name : `${relative}/${name}`;
      let stats;
      try {
        stats = statSync(path.join(root, child));
      } catch {
        unreadable.push(child);
        continue;
      }
      if (stats.isDirectory()) walk(child);
      else out.push(child);
    }
  };
  walk('');
  return out.sort();
}

export function runHostingPayloadCli({
  argv,
  cwd = process.cwd(),
  stdout = process.stdout,
  stderr = process.stderr
}) {
  let configPath = DEFAULT_HOSTING_CONFIG;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--config' && argv[index + 1]) {
      configPath = argv[index + 1];
      index += 1;
    } else {
      stderr.write(`${PAYLOAD_USAGE}\n`);
      return 2;
    }
  }

  let publicDir;
  try {
    publicDir = hostingPublicDir(
      JSON.parse(readFileSync(path.resolve(cwd, configPath), 'utf8'))
    );
  } catch (error) {
    stderr.write(
      `Cannot read hosting config ${configPath}: ${error.message}\n`
    );
    return 2;
  }

  const root = path.resolve(cwd, publicDir);
  try {
    if (!statSync(root).isDirectory()) throw new Error('not a directory');
  } catch {
    stderr.write(
      `Hosting public directory ${publicDir} is missing; build first (corepack pnpm run build).\n`
    );
    return 2;
  }

  const unreadable = [];
  const files = listFiles(root, unreadable);
  // Nothing scanned is not a pass. Unreadable entries still report as findings.
  if (files.length === 0 && unreadable.length === 0) {
    stderr.write(
      `Hosting public directory ${publicDir} holds no files; build first (corepack pnpm run build).\n`
    );
    return 2;
  }
  const { scanned, findings } = scanHostingPayload({
    files,
    // latin1 keeps every byte, so binary files cannot throw on decode.
    readSource: (file) => readFileSync(path.join(root, file), 'latin1')
  });

  findings.push(
    ...unreadable.map((entry) => `${entry}: unreadable, scan incomplete`)
  );
  if (findings.length > 0) {
    stderr.write(
      `Hosting payload FAIL: ${findings.length} finding(s) in ${publicDir} (${scanned} files)\n`
    );
    for (const finding of findings) stderr.write(`  ${finding}\n`);
    return 1;
  }
  stdout.write(
    `Hosting payload PASS: ${scanned} files in ${publicDir}, no credential-like path or content.\n`
  );
  return 0;
}

if (isDirectRun(import.meta.url)) {
  process.exit(runHostingPayloadCli({ argv: process.argv.slice(2) }));
}
