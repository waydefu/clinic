import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';

import { API_CLOUD_ALWAYS_REQUIRED_ENV } from '../apps/api/src/platform/runtime/c1-required-config.js';
import {
  evaluateRequiredCloudConfig,
  loadC1ConfigContract,
  redactConfigForLogs,
  requiredCloudConfigNames
} from './c1-config-contract.mjs';
import { envNamesRead } from './c1-env-read-inventory.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const contract = loadC1ConfigContract();
const CLASSES = new Set([
  'NON_SECRET_CONFIG',
  'SECRET_REFERENCE',
  'RUNTIME_DERIVED',
  'FORBIDDEN_TO_STORE_IN_REPO'
]);
const LOGGABLE = new Set(['NON_SECRET_CONFIG', 'RUNTIME_DERIVED']);

function runtimeSources(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return runtimeSources(path);
    return /\.ts$/.test(entry.name) && !/\.(test|d)\.ts$/.test(entry.name)
      ? [path]
      : [];
  });
}

function runtimeInventory() {
  const bySurface = new Map();
  for (const surface of ['api', 'worker']) {
    const names = new Set();
    for (const path of runtimeSources(join(root, 'apps', surface, 'src'))) {
      for (const name of envNamesRead(readFileSync(path, 'utf8')))
        names.add(name);
    }
    bySurface.set(surface, names);
  }
  return bySurface;
}

describe('environment inventory (B-45): code and contract, no values read', () => {
  it('finds each supported read form and ignores lookalikes', () => {
    const names = envNamesRead(
      [
        "process.env['A_ONE']",
        "env['B_TWO']",
        "environment['C_THREE']",
        'env.D_FOUR',
        "required('E_FIVE')",
        "envelope.NOT_ENV; const developmentMode = 'NOT_ENV_TOO'"
      ].join('\n')
    );
    expect([...names].sort()).toEqual([
      'A_ONE',
      'B_TWO',
      'C_THREE',
      'D_FOUR',
      'E_FIVE'
    ]);
  });

  it('finds double quotes, literal templates and optional reads but not comments', () => {
    const source = [
      'process.env["DOUBLE_QUOTED"]',
      'env[`TEMPLATE_LITERAL`]',
      'environment?.OPTIONAL_VALUE',
      'required("REQUIRED_VALUE")',
      '// process.env.COMMENT_ONLY',
      'const example = "env.STRING_ONLY";'
    ].join('\n');
    expect([...envNamesRead(source)].sort()).toEqual([
      'DOUBLE_QUOTED',
      'OPTIONAL_VALUE',
      'REQUIRED_VALUE',
      'TEMPLATE_LITERAL'
    ]);
  });

  it('finds literal destructured names, aliases, defaults and computed literals', () => {
    const source = [
      "const { FIRST, SECOND: alias, THIRD = 'default', ['FOURTH']: other } = process.env;",
      'const { FIFTH } = environment;'
    ].join('\n');
    expect([...envNamesRead(source)].sort()).toEqual([
      'FIFTH',
      'FIRST',
      'FOURTH',
      'SECOND',
      'THIRD'
    ]);
  });

  it('finds a literal process bracket, lexical const aliases, and typed parameters', () => {
    const source = [
      "process['env']['BRACKET_VALUE'];",
      "const config = process['env'];",
      'const alias = (config as NodeJS.ProcessEnv);',
      'alias.INDIRECT_VALUE;',
      'const { ALIAS_BINDING } = alias;',
      'function read(cfg: NodeJS.ProcessEnv) { cfg.TYPED_PARAMETER; }',
      'function shadow(config: { NOT_ENV: string }) { config.NOT_ENV; }',
      'let mutable = process.env; mutable.MUTABLE_OUT_OF_SCOPE;',
      'const lookalike = {}; lookalike.NOT_ENV_EITHER;'
    ].join('\n');
    expect([...envNamesRead(source)].sort()).toEqual([
      'ALIAS_BINDING',
      'BRACKET_VALUE',
      'INDIRECT_VALUE',
      'TYPED_PARAMETER'
    ]);
  });

  it('finds only statically finite key expressions in a local environment alias', () => {
    const source = [
      'const config = process.env;',
      "const one = 'ONE';",
      "const two = flag ? one : 'TWO';",
      'config[two];',
      'config[(flag ? "THREE" : "FOUR")];',
      'function useUnknown(key: string) { config[key]; }',
      'let mutable = "MUTABLE"; config[mutable];',
      'function shadow(one: string) { config[one]; }'
    ].join('\n');
    expect([...envNamesRead(source)].sort()).toEqual([
      'FOUR',
      'ONE',
      'THREE',
      'TWO'
    ]);
  });

  it('finds the names of a local literal readonly every callback, not arbitrary dynamic collections', () => {
    const source = [
      "const required = ['FIRST', 'SECOND'] as const;",
      'required.every((name) => env[name] !== undefined);',
      'const unknown = externalSource();',
      'unknown.every((name) => env[name] !== undefined);'
    ].join('\n');
    expect([...envNamesRead(source)].sort()).toEqual(['FIRST', 'SECOND']);
  });

  it.each([
    'const { [variable]: value } = process.env;',
    'const { FIRST, ...remaining } = env;',
    'const { FIRST, ...remaining } = (process.env as NodeJS.ProcessEnv);',
    'function read({ [variable]: value }: NodeJS.ProcessEnv) {}',
    'function read({ FIRST, ...remaining } = process.env) {}',
    '({ FIRST, ...remaining } = process.env);',
    '({ [variable]: value } = environment);'
  ])('rejects an unbounded destructuring form: %s', (source) => {
    expect(() => envNamesRead(source)).toThrow(/Cannot inventory/u);
  });

  it('lists literal keys in assignment and typed or default parameter patterns', () => {
    const source = [
      '({ FIRST, ["SECOND"]: other } = (process.env));',
      'function typed({ THIRD: alias }: NodeJS.ProcessEnv) {}',
      'function withDefault({ FOURTH = "fallback" } = process.env) {}',
      'const { FIFTH } = (environment as NodeJS.ProcessEnv);',
      '({ IGNORED, ...rest } = unrelated);'
    ].join('\n');
    expect([...envNamesRead(source)].sort()).toEqual([
      'FIFTH',
      'FIRST',
      'FOURTH',
      'SECOND',
      'THIRD'
    ]);
  });

  it('fails closed when source cannot be parsed', () => {
    expect(() => envNamesRead('function invalid(')).toThrow(
      'Cannot parse an environment inventory source file.'
    );
  });

  // Bounded static inventory, not arbitrary cross-file/indirect or computed
  // accesses. Read forms outside the scanner's declared scope need separate
  // source review; the gate must not claim universal coverage.
  it('classifies each statically inventoried API and worker environment name', () => {
    const read = new Set(
      [...runtimeInventory().values()].flatMap((names) => [...names])
    );
    // Guards against the scanner silently seeing nothing.
    expect(read.has('GOOGLE_CLOUD_PROJECT')).toBe(true);
    expect(read.has('GOOGLE_CALENDAR_ID')).toBe(true);

    const classOf = new Map(
      contract.entries.map((entry) => [entry.name, entry.class])
    );
    const unlisted = [...read.keys()].filter((name) => !classOf.has(name));
    expect(unlisted.sort()).toEqual([]);
    const unclassified = [...read.keys()].filter(
      (name) => !CLASSES.has(classOf.get(name))
    );
    expect(unclassified.sort()).toEqual([]);
  });

  it('maps each contracted API or worker environment variable back to its declared consumer', () => {
    const read = runtimeInventory();
    const missing = [];
    for (const entry of contract.entries) {
      if (!/^[A-Z][A-Z0-9_]*$/.test(entry.name)) continue;
      for (const surface of entry.requiredFor) {
        if (read.has(surface) && !read.get(surface).has(entry.name))
          missing.push(surface + ':' + entry.name);
      }
    }
    expect(missing.sort()).toEqual([]);
  });

  it('keeps the API always-required list (read by name at run time) in the contract', () => {
    const names = envNamesRead(
      readFileSync(
        join(root, 'apps/api/src/platform/runtime/c1-required-config.ts'),
        'utf8'
      )
    );
    expect(API_CLOUD_ALWAYS_REQUIRED_ENV.length).toBeGreaterThan(5);
    for (const name of API_CLOUD_ALWAYS_REQUIRED_ENV) {
      expect(names.has(name), name).toBe(true);
      const entry = contract.entries.find((item) => item.name === name);
      expect(entry, name).toBeDefined();
      expect(entry.cloudRequired, name).toBe(true);
      expect(entry.requiredFor, name).toContain('api');
    }
  });

  it('keeps the worker pilot import required helper local and called only with literal names', () => {
    // This is a review of the one existing helper convention, not a general
    // call graph or a path-wide exemption for unrelated computed reads.
    const source = readFileSync(
      join(root, 'apps/worker/src/pilot/pilot-import.ts'),
      'utf8'
    );
    const file = ts.createSourceFile(
      'pilot-import.ts',
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS
    );
    let declarations = 0;
    const calls = [];
    function visit(node) {
      if (ts.isIdentifier(node) && node.text === 'required') {
        if (
          ts.isVariableDeclaration(node.parent) &&
          node.parent.name === node &&
          node.parent.initializer &&
          ts.isArrowFunction(node.parent.initializer)
        ) {
          declarations++;
        } else {
          expect(ts.isCallExpression(node.parent)).toBe(true);
          expect(node.parent.expression).toBe(node);
          expect(node.parent.arguments).toHaveLength(1);
          const argument = node.parent.arguments[0];
          expect(ts.isStringLiteral(argument)).toBe(true);
          calls.push(argument.text);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(file);
    expect(declarations).toBe(1);
    expect(calls.length).toBeGreaterThan(0);
    const names = envNamesRead(source);
    for (const name of calls) expect(names.has(name), name).toBe(true);
  });

  // MAINTAINER-ROLE-2026-12-15: an empty maintainer list means no maintainer,
  // so the cloud config stays valid without it.
  it('keeps the maintainer allowlist an optional secret reference', () => {
    expect(
      contract.entries.find(
        (entry) => entry.name === 'CALENDAR_PILOT_SYSTEM_ADMIN_EMAILS'
      )
    ).toMatchObject({
      class: 'SECRET_REFERENCE',
      secretId: 'c1-staff-system-admin-allowlist',
      requiredFor: ['api'],
      cloudRequired: false
    });
    expect(requiredCloudConfigNames('api')).not.toContain(
      'CALENDAR_PILOT_SYSTEM_ADMIN_EMAILS'
    );
    for (const value of [undefined, '', '  ']) {
      expect(
        evaluateRequiredCloudConfig(
          { CALENDAR_PILOT_SYSTEM_ADMIN_EMAILS: value },
          'api'
        ).missing.filter((name) => name.includes('SYSTEM_ADMIN'))
      ).toEqual([]);
    }
  });

  it('classifies the synthetic Calendar worker identity as non-secret', () => {
    expect(
      contract.entries.find(
        (entry) => entry.name === 'CALENDAR_PILOT_WORKER_SERVICE_ACCOUNT_EMAIL'
      )
    ).toMatchObject({ class: 'NON_SECRET_CONFIG', cloudRequired: false });
  });
});

describe('log redaction follows the contract class (E1-15)', () => {
  it.each(contract.entries.map((entry) => [entry.name, entry.class]))(
    '%s (%s) with a fake value',
    (name, cls) => {
      const fake = `fake-value-for-${name}`;
      const out = redactConfigForLogs({ [name]: fake }, contract);
      expect(CLASSES.has(cls)).toBe(true);
      if (LOGGABLE.has(cls)) {
        expect(out[name]).toBe(fake);
      } else {
        expect(out[name]).toBe('[redacted]');
        expect(JSON.stringify(out)).not.toContain(fake);
      }
    }
  );

  it('redacts GOOGLE_CALENDAR_ID, which the old name pattern missed', () => {
    expect(
      redactConfigForLogs({ GOOGLE_CALENDAR_ID: 'fake-calendar-id' }, contract)
    ).toEqual({ GOOGLE_CALENDAR_ID: '[redacted]' });
  });

  it('redacts a name the contract does not list, whatever it looks like', () => {
    expect(
      redactConfigForLogs(
        { UNLISTED_PLAIN_NAME: 'fake-a', UNLISTED_SERVICE: 'fake-b' },
        contract
      )
    ).toEqual({
      UNLISTED_PLAIN_NAME: '[redacted]',
      UNLISTED_SERVICE: '[redacted]'
    });
  });

  it('redacts unknown entries without changing the input object', () => {
    const input = {
      GOOGLE_CLOUD_PROJECT: 'synthetic-project',
      UNLISTED_SYNTHETIC_VALUE: 'synthetic-sensitive-value'
    };
    const out = redactConfigForLogs(input, contract);
    expect(out.UNLISTED_SYNTHETIC_VALUE).toBe('[redacted]');
    expect(input.UNLISTED_SYNTHETIC_VALUE).toBe('synthetic-sensitive-value');
    expect(out.GOOGLE_CLOUD_PROJECT).toBe('synthetic-project');
  });

  it('keeps a secret-looking name when the contract says it is not secret', () => {
    const custom = {
      entries: [{ name: 'LOOKS_LIKE_A_TOKEN', class: 'NON_SECRET_CONFIG' }]
    };
    expect(redactConfigForLogs({ LOOKS_LIKE_A_TOKEN: 'fake' }, custom)).toEqual(
      { LOOKS_LIKE_A_TOKEN: 'fake' }
    );
  });
});
