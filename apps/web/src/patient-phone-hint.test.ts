import { describe, expect, it } from 'vitest';

import {
  phoneBeforeNationality,
  phoneHint
} from '../public/modules/patient-registry.js';

// PHONE-FORMAT-2026-12-14：本國只收 09 手機，外國照原規則。國籍還沒選時 domain
// 判斷不了，預約頁先把兩種寫法說清楚。
describe('phone wording before and after the nationality', () => {
  const BOTH =
    '這不是 09 開頭的手機。本國客人請填手機；外國客人請先在下面選「外國」，再填含國碼的電話。';

  it('says nothing while the number is empty', () => {
    expect(phoneBeforeNationality('', '')).toBeUndefined();
    expect(phoneBeforeNationality('   ', '')).toBeUndefined();
  });

  it('a Taiwanese mobile needs no reminder, with or without spaces and dashes', () => {
    expect(phoneBeforeNationality('0912345678', '')).toBeUndefined();
    expect(phoneBeforeNationality('0912 345-678', '')).toBeUndefined();
  });

  it('a landline or a number with a country code explains both ways', () => {
    expect(phoneBeforeNationality('02-2577-0000', '')).toBe(BOTH);
    expect(phoneBeforeNationality('+1 202 555 0123', '')).toBe(BOTH);
  });

  it('once a nationality is chosen the domain rule decides alone', () => {
    expect(phoneBeforeNationality('02-2577-0000', 'domestic')).toBeUndefined();
    expect(
      phoneBeforeNationality('+1 202 555 0123', 'foreign')
    ).toBeUndefined();
  });

  it('the foreign hint carries an example, the domestic one stays empty', () => {
    expect(phoneHint('foreign')).toBe(
      '請填含國碼、聯絡得到的電話，例如 +1 202 555 0123。'
    );
    expect(phoneHint('domestic')).toBe('');
    expect(phoneHint('')).toBe('');
  });
});
