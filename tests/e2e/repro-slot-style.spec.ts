// THROWAWAY (W-20261227-slot-style-hang): how often does the whole tab stop
// answering once the slot calendar's stylesheet arrives? Not for main.
// ARM=A refuses the first download, ARM=C refuses none; support/repro-watch.ts
// notices the hang and scripts/repro-patch.mjs changes how the sheet goes on.
import { expect, test } from './support/test';
import { steps } from './support/repro-watch';
import { login, showPanel } from './support/workbench.js';

const refuse = process.env['REPRO_REFUSE'] === '1';

test('slot style', async ({ page }) => {
  const step = (name: string) => steps.push([name, Date.now()]);
  step('login');
  await login(page);
  let failures = refuse ? 1 : 0;
  await page.route('**/slot-calendar*.css', (route) =>
    failures-- > 0 ? route.abort() : route.continue()
  );
  step('second goto');
  await page.goto('/staff#appointments-section');
  step('open the panel');
  await showPanel(page, 'booking-section');
  const slots = page.locator('#slots');
  step('press retry');
  if (refuse) await slots.getByRole('button', { name: '重試' }).click();
  await expect(slots.locator('[data-sc-month]')).toBeVisible();
  step('calendar on screen');
  // Long enough for the first frames with the calendar on screen.
  await page.waitForTimeout(300);
  await page.evaluate(() => document.body.getBoundingClientRect().height);
});
