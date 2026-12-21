import { describe, expect, it } from 'vitest';

import { totpHelp } from './totp-help.js';

describe('authenticator help', () => {
  it('stays collapsed, as the 2026-11-09 sign-in decision requires', () => {
    expect(totpHelp).toMatch(/^<details class="cp-full">\s*<summary>/);
  });

  it('keeps every step the decision names, in plain words', () => {
    for (const text of [
      '「＋」→「輸入設定金鑰」',
      '帳戶名稱填「一森渼」',
      '類型選「依時間」',
      '「一森渼」那一列',
      '每 30 秒',
      '請找主管重設'
    ])
      expect(totpHelp).toContain(text);
    expect(totpHelp).not.toContain('綁定');
  });
});
