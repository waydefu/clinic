import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  collectFiles,
  dropRetiredSite,
  main,
  planHashedBuild
} from './build-web.mjs';
import {
  resolveBuildProfile,
  syntheticArtifactFindings,
  syntheticMarkers
} from './web-artifact-profile.mjs';

const publicDir = fileURLToPath(new URL('../apps/web/public', import.meta.url));
const markers = {
  passwords: ['fixture-pw-1'],
  storageKeyPrefixes: ['fx_key_v']
};
const manifest = new Map([
  ['store.js', 'store.abc.js'],
  ['patient.html', 'patient.html']
]);

describe('resolveBuildProfile', () => {
  it('defaults to synthetic and rejects unknown values', () => {
    expect(resolveBuildProfile({})).toBe('synthetic');
    expect(resolveBuildProfile({ WEB_BUILD_PROFILE: 'production' })).toBe(
      'production'
    );
    for (const value of ['', 'prod', 'Production'])
      expect(() => resolveBuildProfile({ WEB_BUILD_PROFILE: value })).toThrow(
        /WEB_BUILD_PROFILE/
      );
  });
});

describe('syntheticArtifactFindings', () => {
  it('reports kinds for a synthetic fixture and nothing for a clean one', () => {
    const outputs = new Map([
      ['store.abc.js', 'const k = "fx_key_v7";'],
      ['patient.html', '<p class="login-hint">fixture-pw-1</p>']
    ]);
    const kinds = syntheticArtifactFindings(outputs, manifest, markers).map(
      (f) => f.kind
    );
    expect(kinds).toEqual(
      expect.arrayContaining([
        'synthetic-module',
        'synthetic-storage-key',
        'demo-password',
        'synthetic-login'
      ])
    );
    const clean = new Map([['patient.html', '<p>hello</p>']]);
    expect(syntheticArtifactFindings(clean, manifest, markers)).toEqual([]);
  });

  it('detects a changed password passed via markers, without echoing it', () => {
    const outputs = new Map([['a.js', 'x = "other-pw-2"']]);
    const found = syntheticArtifactFindings(outputs, new Map(), {
      ...markers,
      passwords: ['other-pw-2']
    });
    expect(found.map((f) => f.kind)).toEqual(['demo-password']);
    expect(JSON.stringify(found)).not.toContain('other-pw-2');
  });

  it('fails closed when markers are unavailable', () => {
    const found = syntheticArtifactFindings(new Map(), new Map(), {
      passwords: [],
      storageKeyPrefixes: []
    });
    expect(found.map((f) => f.kind)).toEqual(['markers-unavailable']);
  });
});

describe('real source', () => {
  // This flips to [] when the second stage removes browser-local mode.
  it('currently reports synthetic content', async () => {
    const files = await collectFiles(publicDir);
    // The real build bundles this file with esbuild; a stub keeps the test light.
    files.set('calendar-pilot-client.js', 'export {};');
    const { outputs, manifest: real } = planHashedBuild(files);
    dropRetiredSite(outputs, real);
    const kinds = syntheticArtifactFindings(
      outputs,
      real,
      await syntheticMarkers(publicDir)
    ).map((f) => f.kind);
    expect(kinds).toContain('synthetic-module');
    expect(kinds).toContain('demo-password');
    expect(kinds).not.toContain('markers-unavailable');
  });
});

describe('dropRetiredSite', () => {
  it('ships no official-site file and keeps the two images still in use', async () => {
    const files = await collectFiles(publicDir);
    files.set('calendar-pilot-client.js', 'export {};');
    const { outputs, manifest: real } = planHashedBuild(files);
    dropRetiredSite(outputs, real);
    for (const names of [[...outputs.keys()], [...real.keys()]]) {
      expect(
        names.filter((name) => /^clinic(\.|-site|-content)/.test(name))
      ).toEqual([]);
      const images = names.filter((name) => name.startsWith('clinic-assets/'));
      expect(images).toHaveLength(2);
      expect(images.join()).toMatch(/clinic-logo.*soft-green-bg/);
    }
    expect(real.has('patient.html')).toBe(true);
    expect(real.has('clinic-booking.css')).toBe(true);
  });

  it('refuses to build when a shipped page still uses a dropped file', () => {
    const outputs = new Map([
      ['patient.html', '<script src="/clinic-content.abc.js"></script>'],
      ['clinic-content.abc.js', '']
    ]);
    const names = new Map([
      ['patient.html', 'patient.html'],
      ['clinic-content.js', 'clinic-content.abc.js']
    ]);
    expect(() => dropRetiredSite(outputs, names)).toThrow(
      /patient\.html still uses clinic-content\.js/
    );
  });
});

describe('main with the production profile', () => {
  it('rejects without leaking passwords and removes a stale distDir', async () => {
    const root = mkdtempSync(join(tmpdir(), 'profile-'));
    const distDir = join(root, 'dist');
    mkdirSync(distDir);
    writeFileSync(join(distDir, 'stale.js'), 'old');
    try {
      const error = await main({
        env: { WEB_BUILD_PROFILE: 'production' },
        distDir
      }).then(
        () => undefined,
        (e) => e
      );
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toContain('synthetic-module');
      for (const password of (await syntheticMarkers(publicDir)).passwords)
        expect(error.message).not.toContain(password);
      expect(existsSync(distDir)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});
