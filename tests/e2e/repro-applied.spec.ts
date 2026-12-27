// THROWAWAY (W-20261227-slot-style-hang): once the follow-up page's stylesheet
// has arrived, when do the elements that were already on the page wear it?
// Not for main.
//
//   ARM=M  main as it is
//   ARM=T  main, then the sheet is disabled and enabled again
//   ARM=P  the file is preloaded, the real stylesheet goes in after the release
//   ARM=D  main, but the stylesheet is switched on in the task after `load`
//   ARM=R  main without the reduced-motion transition on every property
import { appendFileSync, mkdirSync } from 'node:fs';

import { expect, test } from './support/test';
import { contact, open, serve } from './support/followup';

const arm = process.env['ARM'] ?? 'M';
const until = Number(process.env['REPRO_UNTIL'] ?? 0) * 1_000 || Infinity;
const DONE = 'grid 24px 0px 0px 0px 19.2px';

test.skip(() => Date.now() > until, 'time is up');

for (const motion of ['reduce', 'no-preference'] as const)
  test(`stylesheet applied ${arm} ${motion}`, async ({ page }, info) => {
    // Reading a style makes the browser work it out, which could hide the
    // problem: every run starts reading at another point.
    const first = info.repeatEachIndex % 5;
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ reducedMotion: motion });
    await page.addInitScript((from) => {
      const seen: [string, string, number, number, string][] = [];
      const style = () => {
        const block = getComputedStyle(
          document.querySelector('#contact-section')!
        );
        const title = getComputedStyle(
          document.querySelector('#contact-heading')!
        );
        return [
          block.display,
          block.marginTop,
          title.marginTop,
          title.paddingTop,
          title.borderTopWidth,
          title.fontSize
        ].join(' ');
      };
      const sheet = () => {
        const found = [...document.styleSheets].find((one) =>
          one.href?.includes('workbench-followup')
        );
        return found === undefined
          ? 'no sheet'
          : `media=${found.media.mediaText} disabled=${found.disabled}`;
      };
      Object.assign(window, {
        __seen: seen,
        __now: () => `${sheet()} ${style()}`
      });
      const read = (index: number, at: string) => {
        if (index < from) return;
        seen.push([
          at,
          style(),
          Math.round(
            document.querySelector('.contact-more')!.getBoundingClientRect()
              .top + scrollY
          ),
          document.getAnimations().length,
          sheet()
        ]);
      };
      const watch = new MutationObserver(() => {
        if (document.querySelector('[data-contact-row]') === null) return;
        watch.disconnect();
        read(0, 'now');
        requestAnimationFrame(() => read(1, 'frame'));
        setTimeout(() => read(2, '100ms'), 100);
        setTimeout(() => read(3, '1s'), 1_000);
        setTimeout(() => {
          read(4, '3s');
          Object.assign(window, { __done: true });
        }, 3_000);
      });
      watch.observe(document, { childList: true, subtree: true });
    }, first);
    await serve(page, { contacts: [contact('appointment_a')] });
    await open(page);
    await page.waitForFunction(() => '__done' in window);
    const seen = await page.evaluate(
      () =>
        (
          window as unknown as {
            __seen: [string, string, number, number, string][];
          }
        ).__seen
    );
    const top = () =>
      page
        .locator('.contact-more')
        .first()
        .evaluate((node) =>
          Math.round(node.getBoundingClientRect().top + scrollY)
        );
    const before = await top();
    await page.locator('[data-contact-more]').first().click();
    const moved = (await top()) - before;
    mkdirSync('test-results-repro/out', { recursive: true });
    appendFileSync(
      'test-results-repro/out/applied.tsv',
      seen
        .map(([at, style, y, running, sheet], index) =>
          [
            arm,
            motion,
            index === 0 ? 'first' : 'later',
            at,
            style.replace('19.200001px', '19.2px') === DONE ? 'applied' : 'NOT',
            style,
            y - before,
            running,
            sheet
          ].join('\t')
        )
        .concat(
          [
            arm,
            motion,
            'click',
            'click',
            moved === 0 ? 'still' : 'MOVED',
            '-',
            moved,
            0
          ].join('\t')
        )
        .join('\n') + '\n'
    );
    expect(seen.length).toBe(5 - first);
  });
