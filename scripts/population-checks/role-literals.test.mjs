import { describe, expect, it } from 'vitest';

import { checkRoleLiterals } from './role-literals.mjs';

const roles = ['alpha_role', 'beta_role'];
const file = (path, content) => ({ path, content });
const rules = (result) => result.violations.map((v) => v.rule);

describe('checkRoleLiterals', () => {
  it('passes when every literal is allowlisted with the exact count', () => {
    const result = checkRoleLiterals({
      files: [file('a.ts', "const x = 'alpha_role'; const y = 'beta_role';")],
      allowlist: [{ file: 'a.ts', count: 2, reason: 'sample' }],
      roles
    });
    expect(result.violations).toEqual([]);
    expect(result.total).toBe(2);
  });

  it('ignores comments and strings that only contain a role', () => {
    const result = checkRoleLiterals({
      files: [file('a.ts', "// 'alpha_role'\nconst x = 'not alpha_role';")],
      allowlist: [],
      roles
    });
    expect(result.violations).toEqual([]);
  });

  it('flags a literal in a file that is not allowlisted', () => {
    const result = checkRoleLiterals({
      files: [file('a.js', "export const r = 'alpha_role';")],
      allowlist: [],
      roles
    });
    expect(rules(result)).toEqual(['role-literal-unlisted']);
    expect(result.violations[0].at).toBe('a.js:1');
  });

  it('flags a count above the allowlist', () => {
    const result = checkRoleLiterals({
      files: [file('a.ts', "const x = 'alpha_role'; const y = 'alpha_role';")],
      allowlist: [{ file: 'a.ts', count: 1, reason: 'sample' }],
      roles
    });
    expect(rules(result)).toEqual(['role-literal-increased']);
  });

  it('flags a count below the allowlist and asks to lower it', () => {
    const result = checkRoleLiterals({
      files: [file('a.ts', "const x = 'alpha_role';")],
      allowlist: [{ file: 'a.ts', count: 3, reason: 'sample' }],
      roles
    });
    expect(rules(result)).toEqual(['role-literal-decreased']);
    expect(result.violations[0].fix).toContain('count 改成 1');
  });

  it('flags an allowlist row whose file no longer has literals', () => {
    const result = checkRoleLiterals({
      files: [file('a.ts', 'export {};')],
      allowlist: [{ file: 'a.ts', count: 1, reason: 'sample' }],
      roles
    });
    expect(rules(result)).toEqual(['role-literal-decreased']);
  });

  it('requires a reason on every allowlist row', () => {
    const result = checkRoleLiterals({
      files: [file('a.ts', "const x = 'alpha_role';")],
      allowlist: [{ file: 'a.ts', count: 1 }],
      roles
    });
    expect(rules(result)).toEqual(['missing-reason']);
  });

  it('reports zero files for empty input', () => {
    const result = checkRoleLiterals({ files: [], allowlist: [], roles });
    expect(result.files).toBe(0);
    expect(result.violations).toEqual([]);
  });
});
