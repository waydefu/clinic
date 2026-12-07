import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');

describe('P1 public page fixes', () => {
  it('privacy.css honors prefers-reduced-motion', () => {
    expect(read('apps/web/public/privacy.css')).toContain(
      'prefers-reduced-motion: reduce'
    );
  });
  it('privacy page has share tags and clinic contact facts', () => {
    const h = read('apps/web/public/privacy.html');
    for (const t of ['og:title', 'og:description', 'og:type', 'og:url'])
      expect(h).toContain(`property="${t}"`);
    expect(h).toContain('0800-000-913');
    expect(h).toContain('週三至週五 12:00–20:00；週六 10:00–18:00');
  });
  it('404 has description and privacy link', () => {
    const h = read('apps/web/public/404.html');
    expect(h).toContain('name="description"');
    expect(h).toContain('href="/privacy"');
  });
  it('root redirect is 301 in all hosting configs', () => {
    for (const f of [
      'firebase.json',
      'firebase.isolated-preview.json',
      'firebase.isolated-api-preview.json'
    ]) {
      const r = JSON.parse(read(f)).hosting.redirects[0];
      expect([r.source, r.type]).toEqual(['/', 301]);
    }
  });
  it('booking page drops the removed medical-ad claims', () => {
    const h = read('apps/web/public/patient.html');
    expect(h).not.toContain('專注鼻功能');
    expect(h).not.toContain('NoninvasiveProcedure');
  });
});
