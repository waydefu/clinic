import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');

describe('P1 public page fixes', () => {
  it('privacy.css switches transitions off for prefers-reduced-motion', () => {
    // 只縮成 0.01ms 不夠：Safari 要晚幾格才到位。
    expect(read('apps/web/public/privacy.css')).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{\s*\* \{\s*transition: none !important;/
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
