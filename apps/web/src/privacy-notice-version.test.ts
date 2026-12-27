import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  CURRENT_PRIVACY_NOTICE_VERSION,
  PRIVACY_NOTICE_VERSIONS
} from '@beauessence/contracts';

// P5: a policy version id must map to the exact full text people saw.
//
// RULE: editing the notice region of apps/web/public/privacy.html (between the
// `privacy-notice:begin` / `privacy-notice:end` markers) REQUIRES a new entry
// in PRIVACY_NOTICE_VERSIONS (packages/contracts/src/common.ts) and a new
// frozen file docs/legal/privacy-notices/<new-id>.html. Never edit a frozen
// file or an existing manifest entry: the old id must keep reproducing the old
// text byte for byte.
const frozenUrl = (id: string) =>
  new URL(`../../../docs/legal/privacy-notices/${id}.html`, import.meta.url);
const pageUrl = new URL('../public/privacy.html', import.meta.url);

function markedRegion(page: string, id: string): string {
  const begin = `<!-- privacy-notice:begin ${id} -->`;
  const end = '<!-- privacy-notice:end -->';
  const b = page.indexOf(begin);
  const e = page.indexOf(end);
  expect(b).toBeGreaterThanOrEqual(0);
  expect(e).toBeGreaterThan(b);
  const start = page.indexOf('\n', b) + 1;
  const stop = page.lastIndexOf('\n', e) + 1;
  return page.slice(start, stop);
}

describe('privacy notice version manifest (P5)', () => {
  it('every manifest entry hashes to its frozen file', () => {
    for (const [id, entry] of Object.entries(PRIVACY_NOTICE_VERSIONS)) {
      const bytes = readFileSync(frozenUrl(id));
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(
        entry.sha256
      );
    }
  });

  it('the live notice region equals the frozen file of the current version', () => {
    const region = markedRegion(
      readFileSync(pageUrl, 'utf8'),
      CURRENT_PRIVACY_NOTICE_VERSION
    );
    expect(region).toBe(
      readFileSync(frozenUrl(CURRENT_PRIVACY_NOTICE_VERSION), 'utf8')
    );
  });

  // OWNER-ANSWERS-2026-12-27：線上預約不收需求標籤，第 3 版起告知不再提。
  it('the current notice is privacy-v3 and never mentions the request tag', () => {
    expect(CURRENT_PRIVACY_NOTICE_VERSION).toBe('privacy-v3');
    const page = readFileSync(pageUrl, 'utf8');
    expect(page).not.toMatch(/需求標籤|本次門診需求/);
    // 舊版本照原文留著。
    expect(readFileSync(frozenUrl('privacy-v2'), 'utf8')).toContain(
      '本次門診需求標籤'
    );
  });

  it('the displayed version string matches the manifest', () => {
    const page = readFileSync(pageUrl, 'utf8');
    expect(page).toContain(
      `<dd>${PRIVACY_NOTICE_VERSIONS[CURRENT_PRIVACY_NOTICE_VERSION].displayVersion}</dd>`
    );
  });
});
