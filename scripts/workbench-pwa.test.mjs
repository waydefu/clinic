import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { firebaseHostingHeaderBlocks } from '../apps/web/csp-policy.mjs';
import { planHashedBuild } from './web-build-planner.mjs';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url));
const text = (path) => read(path).toString('utf8');
const manifest = () => JSON.parse(text('apps/web/public/manifest.webmanifest'));
const ICONS = [
  'pwa/icon-192.png',
  'pwa/icon-512.png',
  'pwa/icon-maskable-512.png',
  'pwa/apple-touch-icon.png'
];
const CONFIGS = [
  'firebase.json',
  'firebase.isolated-preview.json',
  'firebase.isolated-api-preview.json'
];

describe('workbench home-screen shortcut (PWA)', () => {
  it('declares a standalone manifest scoped to the staff workbench', () => {
    const m = manifest();
    expect(m.display).toBe('standalone');
    expect(m.start_url).toBe('/staff');
    expect(m.scope).toBe('/staff');
    expect(m.name).toContain('一森渼');
    expect(m.short_name.length).toBeGreaterThan(0);
    expect(m.theme_color).toBe('#155c48');
    const sizes = m.icons.map((i) => `${i.sizes}:${i.purpose ?? 'any'}`);
    expect(sizes).toEqual(
      expect.arrayContaining(['192x192:any', '512x512:any', '512x512:maskable'])
    );
    for (const icon of m.icons) {
      expect(read(`apps/web/public${icon.src}`).subarray(1, 4).toString()).toBe(
        'PNG'
      );
    }
  });

  it('links the manifest and iOS tags from the staff page head', () => {
    const head = text('apps/web/public/index.html');
    expect(head).toContain('<link rel="manifest" href="/manifest.webmanifest"');
    expect(head).toContain(
      'rel="apple-touch-icon" href="/pwa/apple-touch-icon.png"'
    );
    for (const name of [
      'apple-mobile-web-app-capable',
      'apple-mobile-web-app-title'
    ])
      expect(head).toContain(`name="${name}"`);
  });

  it('serves the manifest with one Content-Type in all three Hosting configs', () => {
    const expected = firebaseHostingHeaderBlocks('https://x.example').find(
      (b) => b.source === '/manifest.webmanifest'
    );
    expect(expected.headers).toEqual([
      { key: 'Content-Type', value: 'application/manifest+json; charset=utf-8' }
    ]);
    for (const file of CONFIGS)
      expect(
        JSON.parse(text(file)).hosting.headers.some(
          (b) => b.source === '/manifest.webmanifest'
        ),
        file
      ).toBe(true);
    expect(text('apps/web/server.mjs')).toContain("'.webmanifest'");
  });

  it('ships the manifest and icons into dist unchanged', () => {
    const files = new Map([
      ['manifest.webmanifest', text('apps/web/public/manifest.webmanifest')],
      ...ICONS.map((p) => [p, read(`apps/web/public/${p}`)])
    ]);
    const { outputs } = planHashedBuild(files, {
      inventory: { pages: [] },
      registerText: ''
    });
    for (const path of files.keys()) expect(outputs.has(path), path).toBe(true);
  });
});
