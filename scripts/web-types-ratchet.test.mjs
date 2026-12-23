import { describe, expect, it } from 'vitest';

import {
  baselineFailure,
  compareTypeErrors,
  countTypeErrors,
  coverageProblems,
  syntaxErrors
} from './web-types-ratchet.mjs';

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

  it('fails while the baseline is higher than the real count', () => {
    const fixed = compareTypeErrors({ 'a.js': 1 }, { 'a.js': 21 });
    expect(baselineFailure(fixed)).toBe('stale');
    // A file that was cleaned or deleted has to leave the baseline too.
    expect(baselineFailure(compareTypeErrors({}, { 'gone.js': 1 }))).toBe(
      'stale'
    );
    expect(baselineFailure(fixed, { updated: true })).toBeUndefined();
  });

  it('--update never excuses a file that grew', () => {
    const mixed = compareTypeErrors(
      { 'a.js': 1, 'b.js': 2 },
      { 'a.js': 2, 'b.js': 1 }
    );
    expect(baselineFailure(mixed)).toBe('worse');
    expect(baselineFailure(mixed, { updated: true })).toBe('worse');
  });

  it('passes only when every count equals its baseline', () => {
    expect(
      baselineFailure(compareTypeErrors({ 'a.js': 2 }, { 'a.js': 2 }))
    ).toBeUndefined();
  });

  it('fails when a baseline value is not a number', () => {
    expect(
      baselineFailure(compareTypeErrors({ 'a.js': 2 }, { 'a.js': 'x' }))
    ).toBe('worse');
  });

  it('reports syntax errors, which hide every type error', () => {
    const broken = line('apps/web/public/a.js', 'TS1005');
    const typed = line('apps/web/public/a.js', 'TS8010');
    expect(
      syntaxErrors([broken, line('apps/web/public/b.js'), typed].join('\n'))
    ).toEqual([broken, typed]);
  });

  describe('coverage', () => {
    const config = {
      compilerOptions: { checkJs: true },
      files: ['./public/a.js']
    };
    const a = { path: 'apps/web/public/a.js', content: '' };
    const b = { path: 'apps/web/public/new/b.js', content: '' };

    it('passes when every source is included or explicitly unchecked', () => {
      expect(coverageProblems({ config, sources: [a] })).toEqual([]);
      expect(
        coverageProblems({
          config,
          sources: [a, b],
          unchecked: { [b.path]: true }
        })
      ).toEqual([]);
    });

    it.each([
      ['checkJs is off', { ...config, compilerOptions: {} }, [a], 'checkJs'],
      [
        'noCheck is on',
        { ...config, compilerOptions: { checkJs: true, noCheck: true } },
        [a],
        'noCheck'
      ],
      ['a file is outside the config', config, [a, b], b.path],
      [
        'a file opts out',
        config,
        [{ ...a, content: '// @ts-nocheck' }],
        '@ts-nocheck'
      ],
      ['nothing was scanned', config, [], '沒有掃到']
    ])('fails when %s', (_name, input, sources, expected) => {
      const problems = coverageProblems({ config: input, sources });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain(expected);
    });
  });
});
