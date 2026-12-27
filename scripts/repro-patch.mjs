// THROWAWAY (W-20261227-slot-style-hang): give one arm its own way of loading
// the slot calendar's stylesheet. Not for main.
import { readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';

const PRESS = 'apps/web/public/modules/press.js';
const PATCHES = {
  T: [
    PRESS,
    "const open = () => (link.sheet.media.mediaText = 'all');",
    `const open = () => {
    link.sheet.media.mediaText = 'all';
    link.sheet.disabled = true;
    link.sheet.disabled = false;
  };`
  ],
  // The link becomes a stylesheet once the file is here and nothing is held;
  // whoever waits for \`load\` hears only the second one.
  P: [
    PRESS,
    `  link.media = 'not all';
  // 改 link.media 會讓 Safari 重新載一次；改樣式表自己的才是當場生效。
  const open = () => (link.sheet.media.mediaText = 'all');
  link.addEventListener('load', () => afterPress(open), { once: true });`,
    `  link.rel = 'preload';
  link.as = 'style';
  link.addEventListener(
    'load',
    (event) => {
      event.stopImmediatePropagation();
      afterPress(() => (link.rel = 'stylesheet'));
    },
    { once: true }
  );`
  ],
  // main, and the 0.01ms transitions of reduced motion are finished on the spot.
  F: [
    PRESS,
    "const open = () => (link.sheet.media.mediaText = 'all');",
    `const open = () => {
    link.sheet.media.mediaText = 'all';
    for (const running of document.getAnimations())
      if (running instanceof CSSTransition) running.finish();
  };`
  ],
  // P with the same finishing touch.
  G: [
    PRESS,
    `  link.media = 'not all';
  // 改 link.media 會讓 Safari 重新載一次；改樣式表自己的才是當場生效。
  const open = () => (link.sheet.media.mediaText = 'all');
  link.addEventListener('load', () => afterPress(open), { once: true });`,
    `  link.rel = 'preload';
  link.as = 'style';
  link.addEventListener(
    'load',
    (event) => {
      event.stopImmediatePropagation();
      link.addEventListener(
        'load',
        () => {
          for (const running of document.getAnimations())
            if (running instanceof CSSTransition) running.finish();
        },
        { once: true, capture: true }
      );
      afterPress(() => (link.rel = 'stylesheet'));
    },
    { once: true }
  );`
  ],
  // main without the one :has() of the late stylesheet.
  H: [
    'apps/web/public/slot-calendar.css',
    '.sc-day:has(small) {',
    '.sc-day.sc-small {'
  ],
  // main, and the change is worked in before anything else happens.
  MF: [
    PRESS,
    "const open = () => (link.sheet.media.mediaText = 'all');",
    `const open = () => {
    link.sheet.media.mediaText = 'all';
    document.body.getBoundingClientRect();
  };`
  ],
  R: [
    'apps/web/public/styles.css',
    `    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;`,
    `    animation-iteration-count: 1 !important;
    transition-property: none !important;`
  ],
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
if (['S', 'SF'].includes(process.argv[2])) {
  // The fix itself, byte for byte as on claude/r31-slot-style-hang.
  const fixed = readFileSync('scripts/repro-press-fixed.txt', 'utf8');
  const drop = '    sheet.deleteRule(last);\n';
  if (fixed.split(drop).length !== 2) throw new Error('cannot patch the fix');
  writeFileSync(
    PRESS,
    process.argv[2] === 'S'
      ? fixed
      : fixed.replace(
          drop,
          `${drop}    document.body.getBoundingClientRect();\n`
        )
  );
  console.log('arm S: the fix');
} else if (patch === undefined)
  console.log(`arm ${process.argv[2]}: nothing to patch`);
else {
  const [file, from, to] = patch;
  const source = readFileSync(file, 'utf8');
  if (source.split(from).length !== 2) throw new Error(`cannot patch ${file}`);
  writeFileSync(file, source.replace(from, to));
  console.log(`arm ${process.argv[2]}: patched ${file}`);
}
