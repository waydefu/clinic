#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { sep } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

// PostToolUse: `check:docs` fails when a document under docs/ is linked from
// neither index page. That failure arrives at the end of a long gate run, far from
// the context that would explain it. This says it at the moment the file is
// written, in one line, and stays silent otherwise.

export const INDEX = 'docs/README.md';
export const HISTORY_INDEX = 'docs/HISTORY.md';

const posix = (value) => value.split(sep).join('/');

export function missingIndexEntry(relativePath, indexText) {
  if (!relativePath.startsWith('docs/')) return false;
  if (!relativePath.endsWith('.md')) return false;
  if (relativePath === INDEX || relativePath === HISTORY_INDEX) return false;
  return !indexText.includes(relativePath.slice('docs/'.length));
}

function main() {
  const payload = JSON.parse(readFileSync(0, 'utf8'));
  const filePath = payload?.tool_input?.file_path;
  if (typeof filePath !== 'string') return;

  const root = posix(payload?.cwd ?? process.cwd());
  const relative = posix(filePath).replace(`${root}/`, '').replace(/^\.\//, '');

  const indexText = [INDEX, HISTORY_INDEX]
    .map((page) => readFileSync(`${root}/${page}`, 'utf8'))
    .join('\n');
  if (!missingIndexEntry(relative, indexText)) return;

  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PostToolUse',
        additionalContext: `${relative} is not linked from ${INDEX} or ${HISTORY_INDEX}. corepack pnpm run check:docs will fail until it is. Current documents go in ${INDEX}; dated review and handoff records go in the "Review record" section of ${HISTORY_INDEX}, retired material under its "Superseded".`
      }
    })
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch {
    // Never let a reminder break an edit.
  }
}
