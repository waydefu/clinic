import { describe, expect, it } from 'vitest';

import { median, rate } from './lab-vitals.mjs';

describe('lab vitals helpers', () => {
  it('takes the median of finite samples only', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, null, 2, 3])).toBe(2.5);
    expect(median([null, undefined])).toBeNull();
  });

  it('rates against the web.dev boundaries', () => {
    expect(rate('lcp', 2500)).toBe('good');
    expect(rate('lcp', 2501)).toBe('needs-improvement');
    expect(rate('lcp', 4001)).toBe('poor');
    expect(rate('cls', 0.3)).toBe('poor');
    expect(rate('tbt', null)).toBe('unavailable');
  });
});
