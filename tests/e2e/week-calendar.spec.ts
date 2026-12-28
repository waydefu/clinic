import type { Page } from '@playwright/test';

import { serve, visit } from './support/followup';
import { expect, test } from './support/test';
import { settle } from './support/text-size';
import {
  STORAGE_KEY,
  createBooking,
  login,
  showPanel,
  seedAppointmentCopies,
  showAllAppointments
} from './support/workbench.js';

// 桌機（寬於 64rem）每天一欄、分初診與回診；手機與平板是一天一段的清單。兩種
// 畫法只畫真實預約，按名字都在原地展開同一張卡片。日期一律固定，不依賴跑測試的時間。

const MOBILE = { width: 375, height: 812 };

/** 週檢視收在「本週排程」的 <details> 裡，量捲動之前要先展開。 */
async function openCalendarPanel(page: Page): Promise<void> {
  await page.goto('/staff#appointments-section');
  await showPanel(page, 'week-section');
}

test.describe('桌機日期欄週曆', () => {
  test.beforeEach(async ({ page }) => {
    // 固定在週三中午：「本週」是哪一週不依賴跑測試的時間。
    await page.clock.setFixedTime(new Date('2030-10-16T12:00:00+08:00'));
    await page.setViewportSize({ width: 1280, height: 900 });
    await login(page);
    await openCalendarPanel(page);
  });

  test('只列四個開診日，休診日寫成一句話，沒有舊的營業時段列', async ({
    page
  }) => {
    await expect(page.locator('.wk-grid')).toBeVisible();
    await expect(page.locator('.wk-headcell')).toHaveCount(4);
    await expect(page.locator('.wk-sub')).toContainText('週一、二、日休診。');
    await expect(page.locator('.wk-key > li')).toHaveText([
      '不開放',
      '已經過了'
    ]);
    await expect(
      page.locator('[data-week-session], .wv-session-label, .wv-hour')
    ).toHaveCount(0);
    // 下一週還沒開始：沒有淡掉的時間，圖例就不寫。
    await page.getByRole('button', { name: '下一週' }).click();
    await expect(page.locator('.wk-key > li')).toHaveText(['不開放']);
    await expect(page.locator('.wk-body .wk-past')).toHaveCount(0);
  });

  // #864 web-booking-modules-9：改成休診之前約好的人，不能從本週頁消失。
  test('臨時休診的那天還有預約：桌機與手機都看得到，日期旁寫休診', async ({
    page
  }) => {
    await page.evaluate(
      ([key, startsAt]) => {
        const state = JSON.parse(localStorage.getItem(key!)!);
        const add = (id: string, name: string, at: string) => {
          state.patients.push({ id: `patient_${id}`, name, phone: '' });
          state.appointments.push({
            id: `appointment_${id}`,
            patientId: `patient_${id}`,
            startsAt: at,
            bookingKind: 'initial',
            status: 'confirmed',
            itemLabel: '',
            version: 1
          });
        };
        add('left', '林淑惠', startsAt!);
        // 平常休診的週一、週二也各有一位：這一週一共六天。
        add('monday', '王麗華', '2030-10-14T06:00:00.000Z');
        add('tuesday', '張家豪', '2030-10-15T06:00:00.000Z');
        state.schedule.dateExceptions = [
          { date: '2030-10-17', kind: 'closed', intervals: [] }
        ];
        localStorage.setItem(key!, JSON.stringify(state));
      },
      [STORAGE_KEY, '2030-10-17T06:00:00.000Z']
    );
    await page.reload();
    await openCalendarPanel(page);
    const day = page.locator('#wk-head-2030-10-17');
    await expect(day).toContainText('休診');
    await expect(
      page.locator('[data-week-event="appointment_left"]')
    ).toBeVisible();
    // 一週六天時，三個字的名字在每一種桌機寬度都要讀得完。
    await expect(page.locator('.wk-head')).toHaveCount(6);
    for (const width of [1100, 1180, 1280, 1360]) {
      await page.setViewportSize({ width, height: 800 });
      // 等畫面照新的寬度排好再量，不然量到的是上一個寬度。
      await page.evaluate(
        () =>
          new Promise((done) =>
            requestAnimationFrame(() => requestAnimationFrame(done))
          )
      );
      const cut = await page.locator('.wk-ev-name').evaluateAll((names) =>
        names
          .filter(
            (name) =>
              name.scrollWidth > name.clientWidth ||
              // 行高等於字高時，字本身會多出 1px；少一行才算被切掉。
              name.scrollHeight > name.clientHeight + 4
          )
          .map((name) => name.textContent)
      );
      expect(cut, `${width} 寬`).toEqual([]);
    }
    await page.setViewportSize({ width: 375, height: 800 });
    await expect(page.locator('.wk-list')).toBeVisible();
    await expect(day).toContainText('休診');
    await page.locator('[data-week-event="appointment_left"]').click();
    await expect(page.locator('.wk-open')).toContainText('林淑惠');
  });

  test('格子夠寬時姓名旁有時間；放不下就收起時間，名字留著；圖例寫出底色', async ({
    page
  }) => {
    await page.evaluate((key) => {
      const state = JSON.parse(localStorage.getItem(key)!);
      for (const [id, name, at] of [
        ['noon', '林淑惠', '2030-10-17T06:00:00.000Z'],
        ['night', '張家豪', '2030-10-17T10:30:00.000Z'],
        ['long', '歐陽志明先生', '2030-10-18T06:00:00.000Z']
      ]) {
        state.patients.push({ id: `patient_${id}`, name, phone: '' });
        state.appointments.push({
          id: `appointment_${id}`,
          patientId: `patient_${id}`,
          startsAt: at,
          bookingKind: 'initial',
          status: 'confirmed',
          itemLabel: '',
          version: 1
        });
      }
      localStorage.setItem(key, JSON.stringify(state));
    }, STORAGE_KEY);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.reload();
    await openCalendarPanel(page);
    await expect(page.locator('.wk-key > li')).toHaveText([
      '已約',
      '下午',
      '晚上',
      '不開放',
      '已經過了'
    ]);
    const seen = (id: string) =>
      page
        .locator(`[data-week-event="appointment_${id}"]`)
        .evaluate((button) => {
          const inside = (part: string) => {
            const own = button.querySelector(part)!.getBoundingClientRect();
            const frame = button.getBoundingClientRect();
            return (
              own.height > 0 &&
              own.top >= frame.top &&
              own.bottom <= frame.bottom &&
              own.right <= frame.right
            );
          };
          return {
            name: inside('.wk-ev-name'),
            time: inside('.wk-ev-time')
          };
        });
    await expect(
      page.locator('[data-week-event="appointment_noon"] .wk-ev-time')
    ).toHaveText('14:00');
    expect(await seen('noon')).toEqual({ name: true, time: true });
    expect(await seen('night')).toEqual({ name: true, time: true });
    expect(await seen('long')).toEqual({ name: true, time: false });
  });

  test('空週沒有假事件；斜線只畫在不開放的地方', async ({ page }) => {
    await expect(page.locator('#week-view [data-week-event]')).toHaveCount(0);
    await expect(page.locator('.wk-ev')).toHaveCount(0);
    await expect(page.locator('.wk-off').first()).toBeVisible();
  });

  test('空週不產生巢狀垂直捲動，上一週、下一週與回到本週都能用', async ({
    page
  }) => {
    // #week-view 自己不是捲動容器：時間軸跟著頁面往下捲。
    await expect(page.locator('.week-view')).toHaveCSS('overflow-y', 'visible');
    const range = page.locator('#week-range');
    // 本週頁是用到才載入的：等日期寫上去再記，不然會記到空字串。
    await expect(range).not.toBeEmpty();
    const first = await range.textContent();
    await expect(page.locator('#week-today')).toBeHidden();
    await page.locator('#week-next').click();
    await expect(range).not.toHaveText(first!);
    await expect(page.locator('#week-title')).toHaveText('一週');
    await page.locator('#week-today').click();
    await expect(range).toHaveText(first!);
    await expect(page.locator('#week-title')).toHaveText('本週');
  });

  test('1 月 1 日與 12 月 31 日所在的那一週：跨年的日期寫明年份', async ({
    page
  }) => {
    await page.clock.setFixedTime(new Date('2029-12-31T09:00:00+08:00'));
    await login(page);
    await showPanel(page, 'week-section');
    await expect(page.locator('#week-range')).toHaveText(
      '12月31日到2030年1月6日'
    );
    await page.locator('#week-next').click();
    await expect(page.locator('#week-range')).toHaveText(
      '2030年1月7日到1月13日'
    );
  });
});

test.describe('行動版週檢視', () => {
  test.use({ viewport: MOBILE });
  // 時鐘固定在開診前：用真的時間時，過了第一個時段（台北 10:00）半小時，新建的預約就變成
  // 「未到」，標籤與列的排版跟著變，測試結果隨 CI 跑的時刻而不同。
  test.beforeEach(async ({ page }) => {
    await page.clock.setFixedTime(new Date('2030-10-16T08:00:00+08:00'));
  });

  // 時間網格在手機寬度放不下，也沒有橫捲的空間：改成一天一段的清單，只往下捲。
  test('手機改用清單，且完全沒有水平捲動', async ({ page }) => {
    await login(page);
    await createBooking(page);
    // 錨定到被渲染的那一週；理由見 seedAppointmentCopies 的註解。
    await seedAppointmentCopies(page, 1);
    await openCalendarPanel(page);

    const host = page.locator('#week-view');
    await expect(host.locator('.wk-list')).toBeVisible();
    await expect(host.locator('.wk-grid')).toHaveCount(0);

    const scroll = await host.evaluate((element) => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth
    }));
    expect(scroll.scrollWidth).toBeLessThanOrEqual(scroll.clientWidth);
    const page2 = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth
    }));
    expect(page2.scrollWidth).toBeLessThanOrEqual(page2.clientWidth);
  });

  // 清單跟著頁面自然流動，不能有自己的高度上限與捲動容器。
  test('清單不得有自己的捲動容器', async ({ page }) => {
    await login(page);
    await createBooking(page);
    await seedAppointmentCopies(page, 1);
    await openCalendarPanel(page);

    const box = await page.locator('#week-view').evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        maxHeight: style.maxHeight,
        overflowY: style.overflowY,
        hidden: element.scrollHeight - element.clientHeight
      };
    });

    expect(box.maxHeight).toBe('none');
    expect(box.hidden).toBeLessThanOrEqual(0);
  });

  // 兩種畫法只畫一種，不會有兩個同名按鈕。
  test('一筆預約只出現一個可點事件，高度至少 44px', async ({ page }) => {
    await login(page);
    await createBooking(page);
    await seedAppointmentCopies(page, 1);
    await openCalendarPanel(page);

    const events = page.locator('#week-view [data-week-event]');
    await expect(events).toHaveCount(1);
    const box = await events.first().boundingBox();
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
  });

  test('390 寬：清單不截斷，列有下框線，休診說明在清單上方', async ({
    page
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await login(page);
    await createBooking(page);
    await seedAppointmentCopies(page, 1);
    await openCalendarPanel(page);

    const sub = page.locator('.wk-sub');
    await expect(sub).toContainText('休診');
    const lastEvent = page.locator('#week-view .wk-row').last();
    await expect(lastEvent).toBeVisible();
    await expect(lastEvent).toHaveCSS('border-bottom-width', '1px');
    const [host, event, subBox] = await Promise.all([
      page.locator('#week-view').boundingBox(),
      lastEvent.boundingBox(),
      sub.boundingBox()
    ]);
    expect(event!.y + event!.height).toBeLessThanOrEqual(
      host!.y + host!.height + 0.5
    );
    expect(subBox!.y).toBeLessThanOrEqual(event!.y);

    // 時間、名字、掛號別在同一行；名字旁的小箭頭表示可以打開。
    const [time, name, kind] = await Promise.all(
      ['.wk-time', '.wk-who strong', '.wk-kind'].map((part) =>
        lastEvent.locator(part).boundingBox()
      )
    );
    const middle = (box: typeof time) => box!.y + box!.height / 2;
    // 時間是一塊有底色的方塊，比名字高：名字要落在它的上下範圍裡。
    expect(middle(name)).toBeGreaterThan(time!.y);
    expect(middle(name)).toBeLessThan(time!.y + time!.height);
    expect(Math.abs(middle(name) - middle(kind))).toBeLessThan(6);
    await expect(lastEvent.locator('.appt-caret')).toBeVisible();

    // 打開後「初診、項目、電話」只寫一次。
    await lastEvent.click();
    await expect(page.locator('#week-view .wk-open-what')).toBeVisible();
    await expect(page.locator('#week-view .appt-what-line')).toBeHidden();
  });

  test('事件帶著完整標籤（姓名、時間、初診或回診、狀態）', async ({ page }) => {
    await login(page);
    await createBooking(page);
    await seedAppointmentCopies(page, 1);
    await openCalendarPanel(page);

    const label = await page
      .locator('#week-view [data-week-event]')
      .first()
      .getAttribute('aria-label');
    expect(label).toContain('測試患者甲');
    expect(label).toContain('初診');
    expect(label).toContain('已約');
  });

  test('鍵盤：Tab 走到的事件不被黏住的訊息或底部導覽蓋住，Enter 展開、Esc 收起並回到原處', async ({
    page
  }) => {
    await login(page);
    await createBooking(page);
    const ids = await seedAppointmentCopies(page, 12);
    await openCalendarPanel(page);
    const last = page.locator(`#week-view [data-week-event="${ids.at(-1)}"]`);
    await last.focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    await expect(last).toBeFocused();
    await expect
      .poll(() =>
        last.evaluate((element) => {
          const box = element.getBoundingClientRect();
          const covers = ['#status', '#workspace-navigation'].map(
            (selector) => {
              const bar = document
                .querySelector(selector)!
                .getBoundingClientRect();
              return box.bottom > bar.top && box.top < bar.bottom;
            }
          );
          return covers.some(Boolean);
        })
      )
      .toBe(false);
    await page.keyboard.press('Enter');
    const host = page.locator(
      `#week-view [data-appointment-card="${ids.at(-1)}"]`
    );
    await expect(host.locator('.appt-detail')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(host).toHaveCount(0);
    await expect(last).toBeFocused();
  });
});

test.describe('桌機日期欄事件', () => {
  test('寬螢幕只畫日期欄，真實預約只產生一個事件', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await login(page);
    await createBooking(page);
    await seedAppointmentCopies(page, 1);
    await openCalendarPanel(page);

    const host = page.locator('#week-view');
    await expect(host.locator('.wk-grid')).toBeVisible();
    await expect(host.locator('.wk-list')).toHaveCount(0);
    await expect(host.locator('[data-week-event]')).toHaveCount(1);
  });

  for (const width of [1280, 600]) {
    test(`按名字在原地打開那一筆，不跳頁；改期面板與到診都在卡片裡（${width}px）`, async ({
      page
    }) => {
      // 固定在週六早上（10:00 開診）：seed 排在當天，到診的日期規則成立。
      await page.clock.setFixedTime(new Date('2030-10-19T09:00:00+08:00'));
      await page.setViewportSize({ width, height: 900 });
      await login(page);
      await createBooking(page);
      const ids = await seedAppointmentCopies(page, 3);
      await openCalendarPanel(page);

      const target = ids[1]!;
      const event = page.locator(`#week-view [data-week-event="${target}"]`);
      await event.click();
      const card = page.locator(
        `#week-view [data-appointment-card="${target}"]`
      );
      await expect(card.locator('.appt-detail')).toBeVisible();
      await expect(page.locator('#week-section')).toBeVisible();
      await expect(page.locator('#appointments-section')).toBeHidden();
      await expect(card.locator('.wk-close')).toBeFocused();

      // 改期：卡片裡開面板，不離開本週。
      await card.locator('[data-card-reschedule]').click();
      await expect(card.locator('[data-reschedule-form]')).toBeVisible();
      await card.locator('[data-card-panel-close]').first().click();

      // 到診：確認後狀態變了，週格上那一筆跟著更新。
      await card.locator('[data-appointment-action="arrive"]').click();
      const dialog = page.locator('dialog.confirm-dialog');
      await expect(dialog).toBeVisible();
      await dialog.getByRole('button', { name: /確認到診/ }).click();
      await expect(page.locator('#status')).toContainText('已記錄到診');

      // 按 Esc 收起：焦點回到那一塊，週格上那一筆已是「已到診」。
      await page.keyboard.press('Escape');
      await expect(card.locator('.appt-detail')).toHaveCount(0);
      const back = page.locator(`#week-view [data-week-event="${target}"]`);
      await expect(back).toBeFocused();
      await expect(back).toHaveAttribute('aria-label', /已到診/);
    });
  }

  test('換週時卡片收起；第二頁以後的預約也在週格上直接打開', async ({
    page
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await login(page);
    await createBooking(page);
    const ids = await seedAppointmentCopies(page, 25);
    await openCalendarPanel(page);

    const targetId = ids.at(-1);
    if (targetId === undefined) throw new Error('缺少分頁目標預約');
    const event = page.locator(`#week-view [data-week-event="${targetId}"]`);
    await expect(event).toHaveCount(1);
    await event.click();
    const card = page.locator(`[data-appointment-card="${targetId}"]`);
    await expect(card.locator('.appt-detail')).toBeVisible();
    // 找預約那一頁沒有被翻動。
    await expect(page.locator('#appointments-section')).toBeHidden();

    await page.locator('#week-next').click();
    await expect(card).toHaveCount(0);
    await expect(page.locator('.appt-detail')).toHaveCount(0);
  });
});

const NEXT_UP = '#next-up button';
const NAME_B =
  '#today-list [data-appointment-card="appointment_b"] [data-appointment-open]';

// 每次打開工作臺，第一次按名字要等卡片的程式下載。等的時候人已經走開：不在別頁打開卡片，
// 回到本週也不留一個收不掉的空框。
test.describe('第一次打開卡片，還在下載的時候', () => {
  const event = (page: Page, id = 'appointment_a') =>
    page.locator(`#week-view [data-week-event="${id}"]`);
  /** 展開的框，和裡面真的有卡片內容的。空的框兩個數字會不一樣。 */
  const opened = async (page: Page) => {
    const host = page.locator('#week-view [data-appointment-card]');
    return {
      frames: await host.count(),
      cards: await host.locator('.appt-detail').count(),
      elsewhere: await page
        .locator('#today-list .appt-detail, #appointments .appt-detail')
        .count()
    };
  };
  /** 在本週按了名字，卡片的程式還扣著；`arrive` 讓它下載完。 */
  async function press(page: Page, width: number, extra = {}) {
    const file = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<void>();
    await page.route(/\/appointment-card(\.\w+)?\.js/, async (route) => {
      asked.resolve();
      await file.promise;
      return route.continue();
    });
    await page.setViewportSize({ width, height: 844 });
    await page.clock.setFixedTime(new Date('2030-10-16T12:00:00+08:00'));
    await serve(page, {
      rows: [
        visit('appointment_a', {
          startsAt: '2030-10-16T06:00:00.000Z',
          endsAt: '2030-10-16T06:30:00.000Z',
          patient: { name: '王美玲', phone: '0912345678' },
          ...extra
        }),
        visit('appointment_b', {
          startsAt: '2030-10-16T07:00:00.000Z',
          endsAt: '2030-10-16T07:30:00.000Z',
          patient: { name: '李俊傑', phone: '0912000222' },
          ...extra
        })
      ]
    });
    await login(page, 'front', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await showPanel(page, 'week-section');
    await event(page).click();
    await asked.promise;
    return async () => {
      const got = page.waitForResponse(/\/appointment-card(\.\w+)?\.js/);
      file.resolve();
      await (await got).finished();
      await settle(page);
    };
  }

  for (const width of [1280, 390])
    test(`換到找預約再回來：沒有空的框，再按一次就打開（${width}px）`, async ({
      page
    }) => {
      const arrive = await press(page, width);
      await showPanel(page, 'appointments-section');
      await arrive();
      expect((await opened(page)).elsewhere).toBe(0);
      await showPanel(page, 'week-section');
      expect(await opened(page)).toEqual({
        frames: 0,
        cards: 0,
        elsewhere: 0
      });
      await event(page).click();
      await expect
        .poll(() => opened(page))
        .toEqual({ frames: 1, cards: 1, elsewhere: 0 });
    });

  test('按了下一週：藏起來的今天頁不會打開卡片，回到這一週也沒有空的框', async ({
    page
  }) => {
    const arrive = await press(page, 1280);
    await page.locator('#week-next').click();
    await expect(event(page)).toHaveCount(0);
    await arrive();
    expect((await opened(page)).elsewhere).toBe(0);
    await page.locator('#week-prev').click();
    await expect(event(page)).toBeVisible();
    expect(await opened(page)).toEqual({ frames: 0, cards: 0, elsewhere: 0 });
  });

  test('離開又回到同一週，才下載好：照樣打開', async ({ page }) => {
    const arrive = await press(page, 1280);
    await showPanel(page, 'appointments-section');
    await showPanel(page, 'week-section');
    await arrive();
    await expect
      .poll(() => opened(page))
      .toEqual({ frames: 1, cards: 1, elsewhere: 0 });
  });

  // 問「收起來嗎？」的時候按了瀏覽器的上一頁，再選「不存，收起來」：剛才按的那件事不做了。
  for (const width of [1280, 390]) {
    /** 甲開著、備註沒存，按 `next` 之後按上一頁，再選不存。 */
    const leaveWhileAsked = async (page: Page, next: () => Promise<void>) => {
      const ask = page.getByRole('dialog', { name: '收起來嗎？' });
      await page
        .locator('.appt-detail:visible .appt-note-input')
        .fill('要輪椅');
      await next();
      await expect(ask).toBeVisible();
      await page.goBack();
      await expect(page.locator('#overview')).toBeVisible();
      await ask.getByRole('button', { name: '不存，收起來' }).click();
      await expect(ask).toBeHidden();
      await settle(page);
      // 說了不存：不再寫「先幫你留著」。
      await expect(page.locator('#status')).toBeEmpty();
      // 那一頁沒有自己打開任何一張。
      await expect(page.locator('.appt-detail')).toHaveCount(0);
      await expect(page.locator('.is-open')).toHaveCount(0);
    };
    test(`本週：甲沒存、按了乙，問的時候回上一頁：乙不在別頁打開，本週也沒有空的框（${width}px）`, async ({
      page
    }) => {
      const arrive = await press(page, width);
      await arrive();
      await leaveWhileAsked(page, () => event(page, 'appointment_b').click());
      await showPanel(page, 'week-section');
      expect(await opened(page)).toEqual({ frames: 0, cards: 0, elsewhere: 0 });
      await event(page, 'appointment_b').click();
      await expect
        .poll(() => opened(page))
        .toEqual({ frames: 1, cards: 1, elsewhere: 0 });
    });
    test(`本週：甲沒存、按了下一週，問的時候回上一頁：回來還是同一週（${width}px）`, async ({
      page
    }) => {
      const arrive = await press(page, width);
      await arrive();
      await leaveWhileAsked(page, () => page.locator('#week-next').click());
      await showPanel(page, 'week-section');
      await expect(event(page)).toBeVisible();
    });
    test(`找預約：甲沒存、按了乙，問的時候回上一頁：乙不在今天打開（${width}px）`, async ({
      page
    }) => {
      const arrive = await press(page, width);
      await arrive();
      await showPanel(page, 'overview');
      await showPanel(page, 'appointments-section');
      await showAllAppointments(page);
      const open = (id: string) =>
        page
          .locator(`#appointments [data-appointment-card="${id}"]`)
          .locator('[data-appointment-open]')
          .first()
          .click();
      await open('appointment_a');
      await leaveWhileAsked(page, () => open('appointment_b'));
    });
  }

  // 兩次點擊都在等同一次下載：只有最後按的那一位打開。
  for (const width of [1280, 390])
    for (const [name, keys, last] of [
      ['先按甲再按乙：打開乙', ['appointment_b'], '李俊傑'],
      ['連按甲兩下：打開一張甲', ['appointment_a'], '王美玲'],
      ['甲、乙、甲：打開甲', ['appointment_b', 'appointment_a'], '王美玲']
    ] as const)
      test(`${name}（${width}px）`, async ({ page }) => {
        const arrive = await press(page, width);
        for (const id of keys) await event(page, id).click();
        await arrive();
        await expect
          .poll(() => opened(page))
          .toEqual({ frames: 1, cards: 1, elsewhere: 0 });
        await expect(
          page.locator('#week-view [data-appointment-card]')
        ).toContainText(last);
      });

  for (const width of [1280, 390])
    for (const when of ['打開了', '同一瞬間', '框剛出現'] as const)
      test(`下載好以後先按甲，${when}再按乙：換成乙（${width}px）`, async ({
        page
      }) => {
        const arrive = await press(page, width);
        await arrive();
        const card = page.locator('#week-view [data-appointment-card]');
        await expect(card).toContainText('王美玲');
        if (when !== '打開了') {
          // 先收起來。第一位還在打開，第二位就按了。
          await page.keyboard.press('Escape');
          await expect(card).toHaveCount(0);
          await page.locator('#week-view').evaluate((view, now) => {
            const tap = (id: string) =>
              view
                .querySelector<HTMLElement>(`[data-week-event="${id}"]`)
                ?.click();
            if (!now)
              new MutationObserver((_, watching) => {
                if (view.querySelector('[data-appointment-card]') === null)
                  return;
                watching.disconnect();
                tap('appointment_b');
              }).observe(view, { childList: true, subtree: true });
            tap('appointment_a');
            if (now) tap('appointment_b');
          }, when === '同一瞬間');
        } else await event(page, 'appointment_b').click();
        await expect(card).toContainText('李俊傑');
        await expect
          .poll(() => opened(page))
          .toEqual({ frames: 1, cards: 1, elsewhere: 0 });
      });

  // 今天、找預約的清單也是：兩位在同一瞬間按，或都在等同一次下載，只打開後按的那一張。
  for (const panel of ['overview', 'appointments-section'] as const)
    for (const [when, last] of [
      ['還在下載', 'appointment_b'],
      ['還在下載', 'appointment_a'],
      ['下載好以後同一瞬間', 'appointment_b']
    ] as const)
      test(`${panel === 'overview' ? '今天' : '找預約'}，${when}按甲再按${last === 'appointment_b' ? '乙' : '甲'}：只打開後按的`, async ({
        page
      }) => {
        const arrive = await press(page, 1280);
        const list = page.locator(
          panel === 'overview' ? '#today-list' : '#appointments'
        );
        const tapBoth = () =>
          list.evaluate((node, second) => {
            for (const id of ['appointment_a', second])
              node
                .querySelector<HTMLElement>(
                  `[data-appointment-card="${id}"] [data-appointment-open]`
                )
                ?.click();
          }, last);
        await showPanel(page, panel);
        if (panel === 'appointments-section') await showAllAppointments(page);
        await expect(list.locator('[data-appointment-card]')).toHaveCount(2);
        await settle(page);
        if (when === '還在下載') await tapBoth();
        await arrive();
        if (when !== '還在下載') await tapBoth();
        await expect(
          list.locator(`[data-appointment-card="${last}"] .appt-detail`)
        ).toBeVisible();
        await settle(page);
        await expect(page.locator('.appt-detail')).toHaveCount(1);
        await expect(page.locator('.is-open')).toHaveCount(1);
      });

  for (const width of [1280, 390])
    test(`在今天按了名字，換到找預約才下載好：不在那一頁自己打開（${width}px）`, async ({
      page
    }) => {
      const arrive = await press(page, width);
      await showPanel(page, 'overview');
      await page
        .locator(
          '#today-list [data-appointment-card="appointment_a"] [data-appointment-open]'
        )
        .first()
        .click();
      await showPanel(page, 'appointments-section');
      await showAllAppointments(page);
      await expect(
        page.locator('#appointments [data-appointment-card]')
      ).toHaveCount(2);
      await arrive();
      await expect(page.locator('.appt-detail, .is-open')).toHaveCount(0);
      // 再按一次就打開。
      await page
        .locator(
          '#appointments [data-appointment-card="appointment_a"] [data-appointment-open]'
        )
        .first()
        .click();
      await expect(page.locator('.appt-detail')).toHaveCount(1);
    });

  // 上面大大的「下一位」（甲）也會打開卡片：和按名字一樣，只有最後一次算數。
  for (const last of ['甲', '乙'] as const)
    test(`在今天，「下一位」的甲和乙的名字接連按，最後按${last}：只打開${last}`, async ({
      page
    }) => {
      const arrive = await press(page, 1280, { status: 'confirmed' });
      await showPanel(page, 'overview');
      await expect(page.locator('#next-up button')).toBeVisible();
      await page.evaluate(
        (order) => {
          for (const selector of order)
            document.querySelector<HTMLElement>(selector)!.click();
        },
        last === '甲' ? [NAME_B, NEXT_UP] : [NEXT_UP, NAME_B]
      );
      await arrive();
      await expect(
        page.locator(
          `#today-list [data-appointment-card="appointment_${last === '甲' ? 'a' : 'b'}"] .appt-detail`
        )
      ).toBeVisible();
      await settle(page);
      await expect(page.locator('.appt-detail')).toHaveCount(1);
    });
});
