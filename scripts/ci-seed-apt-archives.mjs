import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

import { isDirectRun } from './direct-run.mjs';

// APT treats a file already in /var/cache/apt/archives as downloaded when its
// name and size match, without checking the signed index's SHA256. A restored
// CI cache is therefore only copied back after each .deb is matched, byte for
// byte, to a stanza of the signed (`apt-get update`) index.

export function parseStanzas(text) {
  return text
    .split(/\n\s*\n/)
    .map((block) =>
      Object.fromEntries(
        block
          .split('\n')
          .map((line) => /^([\w-]+):\s*(.*)$/.exec(line))
          .filter(Boolean)
          .map(([, key, value]) => [key, value.trim()])
      )
    )
    .filter((stanza) => stanza.Package);
}

// apt-pkg/acquire-item.cc pkgAcqArchive: QuoteString(name, "_:") '_'
// QuoteString(version, "_:") '_' QuoteString(variant or arch, "_:.") '.' ext.
// Debian name/version/arch syntax leaves only these characters to escape.
export function aptArchiveName(stanza) {
  const quote = (value, bad) =>
    value.replace(bad, (c) => `%${c.charCodeAt(0).toString(16)}`);
  const arch = stanza['Architecture-Variant'] || stanza.Architecture;
  return `${quote(stanza.Package, /[%:_]/g)}_${quote(stanza.Version, /[%:_]/g)}_${quote(arch, /[%:_.]/g)}${path.extname(stanza.Filename)}`;
}

/** Archive file name → SHA256 values the signed index allows under that name. */
export function signedArchives(showOutput) {
  const signed = new Map();
  for (const stanza of parseStanzas(showOutput)) {
    if (!stanza.Filename || !/^[0-9a-f]{64}$/.test(stanza.SHA256 ?? '')) {
      continue;
    }
    const name = aptArchiveName(stanza);
    signed.set(name, (signed.get(name) ?? new Set()).add(stanza.SHA256));
  }
  return signed;
}

function seedAptArchives(cacheDir, archivesDir) {
  const names = existsSync(cacheDir)
    ? readdirSync(cacheDir)
        .filter((name) => name.endsWith('.deb'))
        .sort()
    : [];
  const packageOf = new Map();
  for (const name of names) {
    const control = spawnSync(
      'dpkg-deb',
      ['-f', path.join(cacheDir, name), 'Package'],
      { encoding: 'utf8' }
    );
    if (control.status === 0) packageOf.set(name, control.stdout.trim());
  }
  // Without a version, apt-cache shows every version, so an amd64v3 build
  // and the baseline build of the same version both appear.
  const show = packageOf.size
    ? spawnSync('apt-cache', ['show', ...new Set(packageOf.values())], {
        encoding: 'utf8',
        maxBuffer: 256 * 1024 * 1024
      })
    : { stdout: '' };
  if (show.error) throw show.error;
  const signed = signedArchives(show.stdout);
  const verified = [];
  for (const name of names) {
    const file = path.join(cacheDir, name);
    const sha256 = createHash('sha256')
      .update(readFileSync(file))
      .digest('hex');
    if (signed.get(name)?.has(sha256)) {
      verified.push(file);
    } else {
      console.log(`CI APT seed: dropped ${name} (not in the signed index).`);
    }
  }
  if (verified.length > 0) {
    execFileSync(
      'sudo',
      ['cp', '--update=none', '-t', archivesDir, ...verified],
      { stdio: 'inherit' }
    );
  }
  console.log(
    `CI APT seed: ${verified.length}/${names.length} cached packages verified.`
  );
}

if (isDirectRun(import.meta.url)) {
  try {
    const [cacheDir, archivesDir] = process.argv.slice(2);
    if (!cacheDir || !archivesDir) {
      throw new Error(
        'Usage: node scripts/ci-seed-apt-archives.mjs <cache-dir> <archives-dir>'
      );
    }
    seedAptArchives(cacheDir, archivesDir);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
