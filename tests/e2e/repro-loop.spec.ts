// THROWAWAY (W-20261227-slot-style-hang): the crash is inside replaceChildren,
// where WebKit looks up its :has() selectors. Does it need a stylesheet change
// that has not been worked in yet? Not for main.
import { appendFileSync, mkdirSync } from 'node:fs';
import process from 'node:process';

import { expect, test } from './support/test';
import { login, showPanel } from './support/workbench.js';

const how = process.env['REPRO_NAME'] ?? 'M';

test('loop', async ({ page }) => {
  test.setTimeout(150_000);
  await login(page);
  await page.goto('/staff#appointments-section');
  await showPanel(page, 'booking-section');
  await expect(page.locator('#slots [data-sc-month]')).toBeVisible();
  let crashed = false;
  page.on('crash', () => (crashed = true));
  let rounds = 0;
  let stopped = '';
  const until = Date.now() + 45_000;
  while (Date.now() < until && stopped === '') {
    const batch = page
      .evaluate(async (way) => {
        const STILL =
          '@media (prefers-reduced-motion: reduce) { *, ::before, ::after { transition: none !important; } }';
        const host = document.querySelector('#slots')!;
        const kept = [...host.children].map((child) => child.cloneNode(true));
        for (let round = 0; round < 20; round++) {
          const before = document.querySelector<HTMLLinkElement>(
            'link[href*="slot-calendar"]'
          )!;
          const { href } = before;
          before.remove();
          const said = document.createElement('p');
          const again = document.createElement('button');
          said.textContent = 'x';
          host.replaceChildren(said, again);
          host.getBoundingClientRect();
          const link = document.createElement('link');
          link.rel = 'stylesheet';
          link.href = href;
          link.media = 'not all';
          await new Promise((done) => {
            link.addEventListener('load', () => {
              const sheet = link.sheet!;
              const last = sheet.cssRules.length;
              if (way.startsWith('S')) sheet.insertRule(STILL, last);
              sheet.media.mediaText = 'all';
              if (way.startsWith('S')) {
                document.body.getBoundingClientRect();
                sheet.deleteRule(last);
              }
              // MF and SF work the change in before anything else happens.
              if (way.endsWith('F')) document.body.getBoundingClientRect();
            });
            link.addEventListener('load', done);
            document.head.append(link);
          });
          host.replaceChildren(...kept.map((child) => child.cloneNode(true)));
          host.getBoundingClientRect();
        }
      }, how)
      .then(
        () => 'ok',
        (error: Error) => `error ${error.message.split('\n')[0]}`
      );
    const said = await Promise.race([
      batch,
      new Promise<string>((done) => setTimeout(() => done('silent'), 25_000))
    ]);
    if (said === 'ok') rounds += 20;
    else stopped = said;
  }
  mkdirSync('test-results-repro/out', { recursive: true });
  appendFileSync(
    'test-results-repro/out/loop.tsv',
    `${rounds}\t${crashed}\t${stopped || 'ok'}\n`
  );
});
