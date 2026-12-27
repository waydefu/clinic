// THROWAWAY (W-20261227-slot-style-hang): give one arm its own way of loading
// the slot calendar's stylesheet. Not for main.
import { readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';

const PATCHES = {
  B: [
    'apps/web/public/modules/slot-calendar.js',
    '  styleWhenFree(stylesheet);\n',
    ''
  ],
  D: [
    'apps/web/public/modules/press.js',
    "link.addEventListener('load', () => afterPress(open), { once: true });",
    "link.addEventListener('load', () => setTimeout(() => afterPress(open)), { once: true });"
  ]
};
const patch = PATCHES[process.argv[2]];
if (patch === undefined)
  console.log(`arm ${process.argv[2]}: nothing to patch`);
else {
  const [file, from, to] = patch;
  const source = readFileSync(file, 'utf8');
  if (source.split(from).length !== 2) throw new Error(`cannot patch ${file}`);
  writeFileSync(file, source.replace(from, to));
  console.log(`arm ${process.argv[2]}: patched ${file}`);
}
