// THROWAWAY (W-20261227-slot-style-hang): when a font size changes high up, do
// the elements below start their transitions one level after another? Not for main.
import { appendFileSync, mkdirSync } from 'node:fs';

import { expect, test } from './support/test';

const PAGE = `<!doctype html><style>
@media (prefers-reduced-motion: reduce){*,*::before,*::after{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important}}
#busy{transition:opacity 2s;opacity:1}</style>
<div id=busy>b</div><div class=a><div><div><p><b><i id=x>word</i></b></p></div></div></div>`;

for (const motion of ['reduce', 'no-preference'] as const)
  for (const how of ['plain', 'once', 'loop', 'rule'] as const)
    test(`nested ${motion} ${how}`, async ({ page }) => {
      await page.emulateMedia({ reducedMotion: motion });
      await page.route('**/*', (route) =>
        route.request().url().endsWith('late.css')
          ? route.fulfill({
              contentType: 'text/css',
              body: '.a{font-size:32px;color:rgb(1,2,3)}'
            })
          : route.fulfill({ contentType: 'text/html', body: PAGE })
      );
      await page.goto('/nested');
      const out = await page.evaluate(async (way) => {
        const x = document.querySelector('#x')!;
        const read = () => {
          const { fontSize, color } = getComputedStyle(x);
          return `${fontSize} ${color}`;
        };
        read();
        const busy = document.querySelector<HTMLElement>('#busy')!;
        busy.style.opacity = '0';
        void getComputedStyle(busy).opacity;
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = '/late.css';
        link.media = 'not all';
        const loaded = new Promise((done) =>
          link.addEventListener('load', done)
        );
        document.head.append(link);
        await loaded;
        const moving = new Set(document.getAnimations());
        const sheet = link.sheet!;
        const last = sheet.cssRules.length;
        if (way === 'rule')
          sheet.insertRule(
            '@media (prefers-reduced-motion: reduce) { *, ::before, ::after { transition: none !important; } }',
            last
          );
        sheet.media.mediaText = 'all';
        if (way === 'rule') {
          document.body.getBoundingClientRect();
          sheet.deleteRule(last);
        }
        const turns: number[] = [];
        while (way !== 'plain' && way !== 'rule' && turns.length < (way === 'once' ? 1 : 50)) {
          const started = document
            .getAnimations()
            .filter((one) => one instanceof CSSTransition && !moving.has(one));
          if (started.length === 0) break;
          turns.push(started.length);
          for (const one of started) one.finish();
        }
        const now = read();
        await new Promise((done) => setTimeout(done, 400));
        return `now=${now} later=${read()} turns=${turns} moving=${moving.size} busy=${Number(getComputedStyle(busy).opacity) > 0}`;
      }, how);
      mkdirSync('test-results-repro/out', { recursive: true });
      appendFileSync(
        'test-results-repro/out/nest.tsv',
        `${motion}\t${how}\t${out}\n`
      );
      expect(out).toContain('later=32px');
    });
