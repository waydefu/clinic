import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const tools = [
  'rc-window-preflight.mjs',
  'cp08-matrix-readiness.mjs',
  'cp08-source-evidence.mjs'
];

describe('read-only RC checker entrypoints', () => {
  it.each(tools)(
    'supports direct help without entering operations: %s',
    (file) => {
      const output = execFileSync(
        process.execPath,
        [`scripts/${file}`, '--help'],
        {
          encoding: 'utf8'
        }
      );
      expect(output).toContain(`Usage: node scripts/${file}`);
    }
  );

  it.each(tools)('is safe to import as a module: %s', (file) => {
    const moduleUrl = new URL(file, import.meta.url).href;
    const output = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `await import(${JSON.stringify(moduleUrl)});`
      ],
      { encoding: 'utf8' }
    );
    expect(output).toBe('');
  });
});
