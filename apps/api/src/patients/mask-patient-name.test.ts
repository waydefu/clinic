import { describe, expect, it } from 'vitest';

import { maskPatientName } from './mask-patient-name.js';

describe('maskPatientName', () => {
  it.each([
    ['王傑', '王○'],
    ['王小傑', '王○傑'],
    ['歐陽小明', '歐陽○明'],
    ['𠮷田太郎', '𠮷○'],
    ['王', '○'],
    ['John Smith', 'J○ S○'],
    ['  John   Smith ', 'J○ S○']
  ])('masks %s as %s', (name, masked) => {
    expect(maskPatientName(name)).toBe(masked);
  });

  it.each([
    ['王 傑', '王○'],
    ['王\u3000傑', '王○'],
    ['王\u200b傑', '王○'],
    ['王 小 傑', '王○傑'],
    ['歐陽 小明', '歐陽○明'],
    ['王小傑先生', '王○'],
    ['王傑 先生', '王○'],
    ['王小傑（媽媽）', '王○'],
    ['尤哈尼·伊斯卡卡夫特', '尤○'],
    ['王傑醫生', '王○'],
    ['王傑同學', '王○'],
    ['王 傑 Jay', '王○'],
    ['王\u3000小\u3000傑 Amy', '王○'],
    ['Amy 王 傑', 'A○'],
    ['林（Amy） 小 美', '林○'],
    ['王\u3164傑', '王○'],
    ['さくら', 'さ○'],
    ['さ く ら Amy', 'さ○'],
    ['김 수 Kim', '김○'],
    ['ㄨ ㄤ Amy', 'ㄨ○'],
    ['\u2f8e \u2f29 \u2f5f Amy', '\u2f8e○'],
    ['Nguyễn Văn A', 'N○ V○ A○'],
    ['Иван Петров', 'И○ П○']
  ])('hides a letter, not a space or a note: %j as %s', (name, masked) => {
    expect(maskPatientName(name)).toBe(masked);
  });

  it.each(['', '   ', '\u200b'])('returns undefined for blank %j', (name) => {
    expect(maskPatientName(name)).toBeUndefined();
  });

  it('never returns the full name', () => {
    for (const name of ['王傑', '王小傑', 'John Smith', '歐陽小明']) {
      expect(maskPatientName(name)).not.toBe(name);
    }
  });
});
