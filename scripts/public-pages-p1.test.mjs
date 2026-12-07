import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');

describe('P1 public page fixes', () => {
  it('privacy.css honors prefers-reduced-motion', () => {
    expect(read('apps/web/public/privacy.css')).toContain(
      'prefers-reduced-motion: reduce'
    );
  });
  it('404 has description and privacy link', () => {
    const h = read('apps/web/public/404.html');
    expect(h).toContain('name="description"');
    expect(h).toContain('href="/privacy"');
  });
  it('booking page drops the removed medical-ad claims', () => {
    const h = read('apps/web/public/patient.html');
    expect(h).not.toContain('專注鼻功能');
    expect(h).not.toContain('NoninvasiveProcedure');
  });
});
