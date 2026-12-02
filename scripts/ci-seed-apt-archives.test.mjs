import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { aptArchiveName, signedArchives } from './ci-seed-apt-archives.mjs';

const sha = (text) => createHash('sha256').update(text).digest('hex');
const stanza = (fields) =>
  Object.entries(fields)
    .map(([key, value]) => `${key}: ${value}`)
    .join('\n');

// Synthetic package names; the shapes follow Ubuntu 26.04 Packages stanzas.
const baseline = {
  Package: 'libdemo1',
  Architecture: 'amd64',
  Version: '1:2.0-1ubuntu1',
  Filename: 'pool/main/d/demo/libdemo1_2.0-1ubuntu1_amd64.deb',
  Size: '7',
  SHA256: sha('base-v1'),
  Description: 'demo\n continuation: not a field'
};
const variant = {
  ...baseline,
  Filename: 'pool/main/d/demo/libdemo1_2.0-1ubuntu1_amd64v3.deb',
  SHA256: sha('v3-good'),
  'Architecture-Variant': 'amd64v3'
};

describe('signed APT archive names', () => {
  it('names files exactly as apt stores them, including epoch and variant', () => {
    expect(aptArchiveName(baseline)).toBe(
      'libdemo1_1%3a2.0-1ubuntu1_amd64.deb'
    );
    expect(aptArchiveName(variant)).toBe(
      'libdemo1_1%3a2.0-1ubuntu1_amd64v3.deb'
    );
  });

  it('keeps each stanza of one version under its own name and hash', () => {
    const signed = signedArchives(
      `${stanza(baseline)}\n\n${stanza(variant)}\n`
    );
    expect(signed.get('libdemo1_1%3a2.0-1ubuntu1_amd64.deb')).toEqual(
      new Set([sha('base-v1')])
    );
    // A genuine baseline build must not pass under the amd64v3 file name.
    expect(
      signed.get('libdemo1_1%3a2.0-1ubuntu1_amd64v3.deb')?.has(sha('base-v1'))
    ).toBe(false);
  });

  it('ignores records without a pool file or SHA256 (e.g. dpkg status)', () => {
    const installed = { ...baseline };
    delete installed.Filename;
    const unhashed = { ...variant };
    delete unhashed.SHA256;
    expect(
      signedArchives(`${stanza(installed)}\n\n${stanza(unhashed)}`).size
    ).toBe(0);
  });
});

describe.skipIf(process.platform !== 'linux')('CLI seeding', () => {
  it('copies only byte-identical signed debs and drops a same-size forgery', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'clinic-apt-seed-'));
    try {
      const bin = path.join(root, 'bin');
      const cache = path.join(root, 'cache');
      const archives = path.join(root, 'archives');
      for (const dir of [bin, cache, archives]) mkdirSync(dir);
      const tool = (name, body) => {
        writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`);
        chmodSync(path.join(bin, name), 0o755);
      };
      tool('sudo', 'exec "$@"');
      tool('dpkg-deb', 'basename "$2" | cut -d_ -f1');
      tool('apt-cache', `cat '${path.join(root, 'show.txt')}'`);
      writeFileSync(
        path.join(root, 'show.txt'),
        `${stanza(baseline)}\n\n${stanza(variant)}\n`
      );
      writeFileSync(path.join(cache, aptArchiveName(baseline)), 'base-v1');
      // Same name and size as the signed amd64v3 file, different bytes.
      writeFileSync(path.join(cache, aptArchiveName(variant)), 'v3-evil');
      writeFileSync(path.join(cache, 'unknown_1.0_amd64.deb'), 'x');

      const result = spawnSync(
        process.execPath,
        [
          fileURLToPath(new URL('./ci-seed-apt-archives.mjs', import.meta.url)),
          cache,
          archives
        ],
        {
          encoding: 'utf8',
          env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }
        }
      );
      expect(result.status, result.stderr).toBe(0);
      expect(readdirSync(archives)).toEqual([aptArchiveName(baseline)]);
      expect(result.stdout).toContain(
        `dropped ${aptArchiveName(variant)} (not in the signed index)`
      );
      expect(result.stdout).toContain('1/3 cached packages verified');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('requires both directories', () => {
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('./ci-seed-apt-archives.mjs', import.meta.url))],
      { encoding: 'utf8' }
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Usage:');
  });
});
