import { contact, serve } from './support/followup';
import { expect, test } from './support/test';
import { login, showPanel } from './support/workbench';

// 手機在確認框點兩下：第二下不可以穿過去，按到後面另一位的按鈕。資料都是合成值。
test.use({
  hasTouch: true,
  isMobile: true,
  viewport: { width: 390, height: 844 }
});

for (const gap of [80, 150, 300])
  test(`確認「不要再聯絡」連點兩下，隔 ${gap} 毫秒：只記這一位`, async ({
    page
  }) => {
    const served = await serve(page, {
      contacts: Array.from({ length: 12 }, (_, at) =>
        contact(`contact_${String(at).padStart(2, '0')}`, {
          patient: { name: `合成客${at + 1}號`, phone: '0912000111' }
        })
      )
    });
    await login(page, 'admin', { path: '/staff?internalTestBooking=1' });
    await showPanel(page, 'follow-up-section');
    const row = (at: number) => page.locator('[data-contact-row]').nth(at);
    await expect(row(11)).toBeVisible();
    await row(5).locator('[data-contact-more]').tap();
    const quiet = row(5).locator('[data-contact-outcome="do_not_contact"]');
    const yes = page
      .locator('.confirm-dialog[open] .confirm-dialog-actions button')
      .last();
    await quiet.tap();
    await expect(yes).toBeVisible();
    await page.waitForTimeout(500);
    const box = (await yes.boundingBox())!;
    const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    const outcomes = () =>
      served.posted
        .filter(({ path }) => path.endsWith('/contacts/outcome'))
        .map(({ body }) => `${body['target'].id} ${body['outcome']}`);
    await page.touchscreen.tap(at.x, at.y);
    await page.waitForTimeout(gap);
    // 按下第一下以後版面會移動，所以這時才把上一位的「聯絡到了」捲到手指正下面。
    const under = await row(4)
      .locator('[data-contact-outcome="reached"]')
      .evaluate((button, point) => {
        const { top, height } = button.getBoundingClientRect();
        window.scrollBy({
          top: top + height / 2 - point.y,
          behavior: 'instant'
        });
        return button.contains(document.elementFromPoint(point.x, point.y));
      }, at);
    expect(under).toBe(true);
    await page.touchscreen.tap(at.x, at.y);
    // 多等一下：第二下要是穿過去，那一筆這時已經送出。
    await page.waitForTimeout(800);
    expect(outcomes()).toEqual(['contact_05 do_not_contact']);

    // 擋的只有那一下：之後照常按得到。
    await row(3).locator('[data-contact-outcome="reached"]').tap();
    await expect
      .poll(outcomes)
      .toEqual(['contact_05 do_not_contact', 'contact_03 reached']);
  });
