import { describe, expect, it } from 'vitest';

import { maskPatientName } from './mask-patient-name.js';

describe('maskPatientName', () => {
  it.each([
    ['王傑', '王○'],
    ['王小傑', '王○傑'],
    ['歐陽小明', '歐陽○明'],
    ['𠮷田太郎', '𠮷田○郎'],
    ['王', '○'],
    ['John Smith', 'J○ S○'],
    ['  John   Smith ', 'J○ S○']
  ])('masks %s as %s', (name, masked) => {
    expect(maskPatientName(name)).toBe(masked);
  });

  it.each(['', '   '])('returns undefined for blank %j', (name) => {
    expect(maskPatientName(name)).toBeUndefined();
  });

  it('never returns the full name', () => {
    for (const name of ['王傑', '王小傑', 'John Smith', '歐陽小明']) {
      expect(maskPatientName(name)).not.toBe(name);
    }
  });
});
