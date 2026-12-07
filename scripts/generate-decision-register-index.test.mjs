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
      { title: 'A-2026-12-07：甲', status: 'approved' },
      { title: '2026-11-06：乙', status: 'pending' }
    ]);
  });

  it('marks missing dates and statuses honestly and escapes pipes', () => {
    expect(sectionDate('Recorded inputs')).toBe('—');
    const md = renderIndex([{ title: 'a | b', status: null }]);
    expect(md).toContain('| 1 | a \\| b | — | （未標 Status） |');
  });

  it('committed index matches the current register', async () => {
    const committed = await readFile(path.join(root, INDEX), 'utf8');
    expect(committed).toBe(await build(root));
  });
});
