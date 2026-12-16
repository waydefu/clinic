import { resolve } from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// tsc does not compile the test files, so a `@ts-expect-error` in a test would
// never be checked. This one compiles small snippets itself.
const directory = import.meta.dirname;
const prelude = `
import { z } from 'zod';
import { admitResponse } from './response-contract.js';
const Schema = z
  .object({
    id: z.string(),
    state: z.enum(['open', 'closed']),
    note: z.string().optional(),
    rows: z.array(z.object({ key: z.string() }).strict())
  })
  .strict();
declare const service: {
  valid(): { id: string; state: 'open'; rows: readonly { key: string }[] };
  extra(): { id: string; state: 'open'; rows: { key: string }[]; phone: string };
  optionalExtra(): { id: string; state: 'open'; rows: []; phone?: string };
  nestedExtra(): { id: string; state: 'open'; rows: { key: string; phone: string }[] };
  missing(): { id: string; state: 'open' };
  widened(): { id: string; state: string; rows: { key: string }[] };
};
`;
const snippets = {
  valid: 'admitResponse(Schema, service.valid());',
  literal: "admitResponse(Schema, { id: 'a', state: 'open', rows: [] });",
  extra: 'admitResponse(Schema, service.extra());',
  optionalExtra: 'admitResponse(Schema, service.optionalExtra());',
  nestedExtra: 'admitResponse(Schema, service.nestedExtra());',
  missing: 'admitResponse(Schema, service.missing());',
  widened: 'admitResponse(Schema, service.widened());'
};

function compileErrors(): Map<string, number> {
  const base = ts.readConfigFile(
    resolve(directory, '../../../../../tsconfig.base.json'),
    (path) => ts.sys.readFile(path)
  );
  const { options } = ts.convertCompilerOptionsFromJson(
    (base.config as { compilerOptions: unknown }).compilerOptions,
    directory
  );
  options.noEmit = true;
  const files = new Map(
    Object.entries(snippets).map(([name, call]) => [
      resolve(directory, `snippet-${name}.ts`),
      `${prelude}${call}\n`
    ])
  );
  const disk = ts.createCompilerHost(options);
  const host: ts.CompilerHost = {
    ...disk,
    fileExists: (path) => files.has(resolve(path)) || disk.fileExists(path),
    readFile: (path) => files.get(resolve(path)) ?? disk.readFile(path),
    getSourceFile: (path, languageVersion, ...rest) => {
      const text = files.get(resolve(path));
      return text === undefined
        ? disk.getSourceFile(path, languageVersion, ...rest)
        : ts.createSourceFile(path, text, languageVersion);
    }
  };
  const program = ts.createProgram([...files.keys()], options, host);
  return new Map(
    [...files.keys()].map((path, index) => [
      Object.keys(snippets)[index] ?? path,
      ts.getPreEmitDiagnostics(program, program.getSourceFile(path)).length
    ])
  );
}

describe('admitResponse parameter type', () => {
  it('accepts matching output and rejects extra, missing or widened fields', () => {
    const errors = compileErrors();
    expect(errors.get('valid')).toBe(0);
    expect(errors.get('literal')).toBe(0);
    for (const name of [
      'extra',
      'optionalExtra',
      'nestedExtra',
      'missing',
      'widened'
    ])
      expect(errors.get(name), name).toBeGreaterThan(0);
  }, 60_000);
});
