import { describe, expect, it } from 'vitest';

import { compareTypeErrors, countTypeErrors } from './web-types-ratchet.mjs';

const line = (file, code = 'TS2339') =>
  `${file}(12,3): error ${code}: Property 'x' does not exist on type 'Element'.`;

describe('web type ratchet', () => {
  it('counts per file, skips vendor output and continuation lines', () => {
    expect(
      countTypeErrors(
        [
          line('apps/web/public/a.js'),
          "  Type 'x' is not assignable to type 'y'.",
          line('apps/web/public/a.js', 'TS2345'),
          line('apps/web/public/vendor/domain/b.js'),
          ''
        ].join('\n')
      )
    ).toEqual({ 'apps/web/public/a.js': 2 });
  });

  it('fails a file above its baseline and any new file with an error', () => {
    const { worse, better } = compareTypeErrors(
      { 'a.js': 3, 'new.js': 1, 'b.js': 1 },
      { 'a.js': 2, 'b.js': 4, 'clean.js': 1 }
    );
    expect(worse.map(({ file }) => file)).toEqual(['a.js', 'new.js']);
    expect(better.map(({ file }) => file)).toEqual(['b.js', 'clean.js']);
  });

  it('passes when nothing grew', () => {
    expect(compareTypeErrors({ 'a.js': 2 }, { 'a.js': 2 })).toEqual({
      worse: [],
      better: []
    });
  });
});
