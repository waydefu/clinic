import { describe, expect, it } from 'vitest';

import { totpHelp } from './totp-help.js';

describe('authenticator help', () => {
  it('opens on first set-up by adding the attribute to its first tag', () => {
    // calendar-pilot-entry.js shows totpHelp.replace('>', ' open>') with a new key.
    expect(totpHelp).toMatch(/^<details class="cp-full">/);
    expect(totpHelp.replace('>', ' open>')).toMatch(
      /^<details class="cp-full" open>\s*<summary>/
    );
  });

  it('names the account row and the field the six digits go into', () => {
    expect(totpHelp).toContain('「一森渼」那一列');
    expect(totpHelp).toContain('「驗證碼」欄');
    expect(totpHelp).toContain('空格不用打');
    expect(totpHelp).not.toContain('綁定');
  });
});
