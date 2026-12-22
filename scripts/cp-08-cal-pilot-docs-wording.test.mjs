import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const doc = (path) =>
  readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

describe('CP-08 session and COOP wording', () => {
  const text = doc(
    'docs/plans/2026-10-01-cp-08-regression-evidence-worksheet.md'
  );
  it('states the 7-day absolute session, 10-minute reauth and current COOP', () => {
    expect(text).toContain('絕對 7 天');
    expect(text).toContain('10 分鐘內完成 Google＋TOTP 再驗證');
    expect(text).toContain('same-origin-allow-popups');
  });
});

describe('CAL-PILOT staging expiry separate from C1', () => {
  const text = doc('docs/runbooks/cal-pilot-30-day-bidirectional-sync.md');
  const script = doc('scripts/c1-calendar-sync-bootstrap.mjs');
  const renewal = doc('docs/runbooks/c1-calendar-config-renewal.md');
  it('keeps the script ceiling equal to the documented C1 ceiling', () => {
    expect(script).toContain(
      "C1_CALENDAR_SYNC_MAX_EXPIRES_AT = '2027-03-31T04:51:37Z'"
    );
    expect(text).toContain('C1_CALENDAR_SYNC_MAX_EXPIRES_AT');
    expect(renewal).toContain(
      'C1_CALENDAR_SYNC_EXPIRES_AT=2027-03-31T04:51:37Z'
    );
  });
  it('separates staging 11/28 non-renewal from the C1 ceiling', () => {
    expect(text).toContain('staging 專案');
    expect(text).toContain('不續期');
    expect(text).toMatch(/C1 日曆[\s\S]{0,40}2027-03-31/);
  });
});
