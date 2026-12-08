import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  INDEX,
  build,
  parseSections,
  renderIndex,
  sectionDate
} from './generate-decision-register-index.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('decision register index', () => {
  it('takes one row per ## section and the first Status line inside it', () => {
    const sections = parseSections(
      [
        '# Register',
        '## A-2026-12-07：甲',
        '- Status: approved',
        '- Status: later line ignored',
        '## 2026-11-06：乙',
        'text only',
        '### not a section',
        '- Status: pending'
      ].join('\n')
    );
    expect(sections).toEqual([
      { title: 'A-2026-12-07：甲', status: 'approved', subEntries: false },
      { title: '2026-11-06：乙', status: 'pending', subEntries: true }
    ]);
  });

  it('ignores fenced lines, accepts CRLF and a BOM, and refuses an empty register', () => {
    const sections = parseSections(
      '\uFEFF## A\r\n```\r\n## fake\r\n- Status: fenced\r\n```\r\n- Status: real\r\n'
    );
    expect(sections).toEqual([
      { title: 'A', status: 'real', subEntries: false }
    ]);
    expect(() => parseSections('no sections here')).toThrow(
      /no "## " sections/
    );
  });

  it('marks missing dates and statuses honestly and escapes pipes', () => {
    expect(sectionDate('Recorded inputs')).toBe('—');
    const md = renderIndex([
      { title: 'a | b', status: null, subEntries: false },
      { title: 'c', status: 'pending', subEntries: true }
    ]);
    expect(md).toContain('| a \\| b | — | （未標 Status） |');
    expect(md).toContain('| c | — | （見子條目） |');
  });

  it('committed index matches the current register', async () => {
    const committed = await readFile(path.join(root, INDEX), 'utf8');
    expect(
      committed,
      'stale index: run node scripts/generate-decision-register-index.mjs'
    ).toBe(await build(root));
  });
});
