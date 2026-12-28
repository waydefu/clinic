import type { Page } from '@playwright/test';
import { expect, test } from './support/test';

import {
  chooseWho,
  createBooking,
  login,
  openCard,
  panelStyled,
  STORAGE_KEY,
  showAllAppointments,
  showPanel,
  switchRole,
  waitForScrollIdle
} from './support/workbench.js';
import { serve, visit } from './support/followup.js';
import { hiddenByMenu, onlyText, settle } from './support/text-size.js';

// 工作臺外框：每個頁面一個面板、舊網址仍可用、所有跳轉都先換到對的面板。

async function visiblePanels(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('[data-workspace-panel]')]
      .filter((panel) => !panel.hidden)
      .map((panel) => panel.id)
  );
}

async function expectOnlyPanel(page: Page, id: string): Promise<void> {
  await expect.poll(() => visiblePanels(page)).toEqual([id]);
}

test.describe('舊網址與面板', () => {
  for (const id of [
    'overview',
    'appointments-section',
    'case-section',
    'schedule-section',
    'accounts-section',
    'communications-section',
    'audit-section',
    'business-section'
  ]) {
    test(`舊網址 #${id} 直接打開對的面板`, async ({ page }) => {
      await login(page);
      await page.goto(`/staff#${id}`);
      await expectOnlyPanel(page, id);
      // 登入後網址本來就是 #overview，同一個網址不會再換頁，也就不移焦點。
      if (id !== 'overview')
        await expect(page.locator(`#${id} h2`).first()).toBeFocused();
    });
  }

  for (const id of ['week-section', 'follow-up-section', 'booking-section']) {
    test(`新網址 #${id} 直接打開對的面板`, async ({ page }) => {
      await login(page);
      await page.goto(`/staff#${id}`);
      await expectOnlyPanel(page, id);
    });
  }

  test('今天頁頁首寫今天的日期與星期，並有建立預約', async ({ page }) => {
    await login(page);
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
    await expect(page.locator('#overview h2')).toContainText('今天');
    await expect(page.locator('#overview-date')).toHaveText(
      /^\d{1,2}月\d{1,2}日（[一二三四五六日]）$/
    );
    await expect(
      page.locator('#overview .section-heading .button-primary')
    ).toHaveText(/建立預約/);
  });

  // 今天頁頁首的前一天／選日期／後一天與藏起來的日期欄寫在 index.html 裡，登入後就在；
  // 今天頁的樣式（workbench-daily.css）登入後才載入。那段時間它們的命中區也要 44px，
  // 手機矩陣在哪一刻量都一樣（CI 12/18）。
  test('今天頁的樣式還沒載到時，頁首的日期控制項命中區已是 44px', async ({
    page
  }) => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/workbench-daily*.css', async (route) => {
      await held;
      await route.continue();
    });
    await login(page);
    const sizes = await page.evaluate(() =>
      ['today-prev', 'today-pick', 'today-date', 'today-next'].map((id) => {
        const rect = document.getElementById(id)!.getBoundingClientRect();
        const side = Math.round(Math.min(rect.width, rect.height));
        return `${id} ${side >= 44 ? '≥44' : `${Math.round(rect.width)}×${Math.round(rect.height)}`}`;
      })
    );
    release();
    expect(sizes).toEqual([
      'today-prev ≥44',
      'today-pick ≥44',
      'today-date ≥44',
      'today-next ≥44'
    ]);
  });
});

test.describe('只畫目前的面板', () => {
  test('沒打開的面板不會被畫，切過去才畫', async ({ page }) => {
    await login(page);
    await page.evaluate(() => {
      const log = { week: 0 };
      (window as unknown as { __drawn: typeof log }).__drawn = log;
      new MutationObserver((records) => {
        log.week += records.length;
      }).observe(document.getElementById('week-view')!, {
        childList: true,
        subtree: true
      });
    });
    await createBooking(page);
    await page.locator('[data-workspace-nav][href="#overview"]').click();
    await expectOnlyPanel(page, 'overview');
    // 建立預約、換頁都做過了，本週的畫面一次都沒有被畫。
    expect(
      await page.evaluate(
        () => (window as unknown as { __drawn: { week: number } }).__drawn.week
      )
    ).toBe(0);
    await page.locator('[data-workspace-nav][href="#week-section"]').click();
    await expectOnlyPanel(page, 'week-section');
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __drawn: { week: number } }).__drawn.week
        )
      )
      .toBeGreaterThan(0);
  });

  test('切回去畫的是最新資料，不是留著舊畫面', async ({ page }) => {
    await login(page);
    await createBooking(page, { name: '測試患者甲' });
    await showAllAppointments(page);
    await expect(page.locator('[data-appointment-card]')).toHaveCount(1);
    // 離開清單，在別的面板多建一筆；切回清單時兩筆都在。
    await createBooking(page, { name: '測試患者乙', phone: '0922333444' });
    await expectOnlyPanel(page, 'appointments-section');
    await expect(page.locator('[data-appointment-card]')).toHaveCount(2);
    await expect(page.locator('#appointments')).toContainText('測試患者乙');
  });
});

test.describe('跳轉先換面板再聚焦', () => {
  test('今天頁的建立預約換到建立預約面板並聚焦標題', async ({ page }) => {
    await login(page);
    await page
      .locator('#overview .section-heading [data-booking-shortcut]')
      .click();
    await expectOnlyPanel(page, 'booking-section');
    await expect(page.locator('#booking-heading')).toBeFocused();
    expect(new URL(page.url()).hash).toBe('#booking-section');
  });

  // 第一次打開時那一頁的程式要另外載入，載好後會再打開一次，並在下一輪事件把焦點放到
  // 標題。表單一出現就點進姓名欄的人（或測試），焦點不能被搶回標題，否則字會打到標題上
  // （12/18 CI：calendar-pilot-correction 在 WebKit 偶發姓名沒打進去）。這裡在表單出現的
  // 同一刻就聚焦姓名欄，讓那一輪事件一定排在後面。
  test('建立預約頁第一次載入時，表單一出現就點進姓名欄，焦點不會被搶回標題', async ({
    page
  }) => {
    await login(page);
    await page.evaluate(() => {
      const workflow = document.getElementById('booking-workflow')!;
      new MutationObserver((_records, observer) => {
        if (workflow.hidden) return;
        observer.disconnect();
        document.getElementById('booking-name')!.focus();
      }).observe(workflow, { attributes: true, attributeFilter: ['hidden'] });
    });
    await page
      .locator('#overview .section-heading [data-booking-shortcut]')
      .click();
    await expectOnlyPanel(page, 'booking-section');
    const name = page.locator('#booking-name');
    await expect(name).toBeVisible();
    // 載好後排定的那一輪事件跑完再看焦點。
    await page.evaluate(
      () => new Promise((resolve) => setTimeout(resolve, 50))
    );
    await expect(name).toBeFocused();
    await name.pressSequentially('測試');
    await expect(name).toHaveValue('測試');
  });

  // 表單原本就開著時照舊移焦點：樣式第一次沒載到、按重試之後，從表單裡的按鈕按 Alt+N
  // 還是到第一個選項（審查 12/18：用「載入中打開過」當旗標時會留到這一次而跳過）。
  test('樣式第一次沒載到、重試後，從表單裡按 Alt+N 仍聚焦第一個選項', async ({
    page
  }) => {
    let failed = false;
    await page.route('**/workbench-booking*.css', async (route) => {
      if (failed) return route.continue();
      failed = true;
      return route.abort();
    });
    await login(page);
    await page
      .locator('#overview .section-heading [data-booking-shortcut]')
      .click();
    await page.locator('#booking-loading button').click();
    await expect(page.locator('#booking-loading')).toHaveText('');
    await page.locator('#booking-form button[type="submit"]').focus();
    await page.keyboard.press('Alt+N');
    await expect(page.locator('#booking-kind [value="initial"]')).toBeFocused();
  });

  // 月曆重畫會把焦點交給新的同一顆按鈕（WebKit 在排定的聚焦之前就重畫）；焦點原本就在
  // 表單裡，Alt+N 照舊到第一個選項（審查 12/18）。
  test('焦點在月曆日期上按 Alt+N，仍聚焦第一個選項', async ({ page }) => {
    await login(page);
    await page
      .locator('#overview .section-heading [data-booking-shortcut]')
      .click();
    await expectOnlyPanel(page, 'booking-section');
    const day = page.locator('#slots [data-slot-day][tabindex="0"]');
    await expect(day).toBeVisible();
    await day.focus();
    await page.keyboard.press('Alt+N');
    await expect(page.locator('#booking-kind [value="initial"]')).toBeFocused();
  });

  test('Alt+N 從任何面板都到建立預約並聚焦第一個選項', async ({ page }) => {
    await login(page);
    await page.locator('[data-workspace-nav][href="#week-section"]').click();
    await expectOnlyPanel(page, 'week-section');
    await page.keyboard.press('Alt+N');
    await expectOnlyPanel(page, 'booking-section');
    await expect(page.locator('#booking-kind [value="initial"]')).toBeFocused();
  });

  test('/ 從任何面板都到找預約並聚焦搜尋', async ({ page }) => {
    await login(page);
    await page.locator('[data-workspace-nav][href="#week-section"]').click();
    await expectOnlyPanel(page, 'week-section');
    await page.keyboard.press('/');
    await expectOnlyPanel(page, 'appointments-section');
    await expect(page.locator('#appointment-search')).toBeFocused();
  });

  test('預約建立後換到找預約，並找得到那一筆', async ({ page }) => {
    await login(page);
    await createBooking(page);
    await expectOnlyPanel(page, 'appointments-section');
    await showAllAppointments(page);
    await expect(page.locator('#appointments')).toContainText('測試患者甲');
  });

  test('週檢視點事件在原地展開那一筆，不換頁', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    // 固定在星期一早上：可約範圍的第一個時段一定在本週。
    await page.clock.setFixedTime(new Date('2030-10-14T09:00:00+08:00'));
    await login(page);
    await createBooking(page);
    await page.locator('[data-workspace-nav][href="#week-section"]').click();
    await expectOnlyPanel(page, 'week-section');
    await page.locator('#week-view [data-week-event]').first().click();
    await expectOnlyPanel(page, 'week-section');
    await expect(
      page.locator('#week-view [data-appointment-card] .appt-detail')
    ).toBeVisible();
  });

  test('今日提醒沒有事項時彈窗只說沒有', async ({ page }) => {
    await login(page);
    await page.locator('#nav-bell').click();
    await expect(page.locator('#notification-popover')).toBeVisible();
    await expect(
      page.locator('#notification-list [data-bell-kind]')
    ).toHaveCount(0);
    await expect(page.locator('#notification-summary')).toContainText('沒有');
  });
});

test('今日提醒彈窗：患者自己取消一列，按了換到找預約並篩到客人自己取消', async ({
  page
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await login(page);
  await createBooking(page);
  await page.evaluate((key) => {
    const state = JSON.parse(window.localStorage.getItem(key) ?? 'null');
    state.appointments[0].status = 'cancelled';
    state.appointments[0].patientCancelledAt = new Date().toISOString();
    window.localStorage.setItem(key, JSON.stringify(state));
  }, STORAGE_KEY);
  await page.goto('/staff#overview');
  await page.reload();
  await expect(page.locator('#nav-bell-dot')).toHaveText('1');
  await page.locator('#nav-bell').click();
  const rows = page.locator('#notification-list [data-bell-kind]');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('客人自己取消了');
  await rows.first().click();
  await expectOnlyPanel(page, 'appointments-section');
  await expect(page.locator('#appointment-status-filter')).toHaveValue('self');
  await expect(page.locator('[data-appointment-card]')).toHaveCount(1);
});

test.describe('線上資料', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  async function openToday(
    page: Page,
    role: 'admin' | 'front' = 'front',
    { styled = true } = {}
  ) {
    await page.clock.setFixedTime(new Date('2030-10-16T14:00:00+08:00'));
    const row = (id: string, name: string, time: string) =>
      visit(id, {
        status: 'confirmed',
        startsAt: new Date(`2030-10-16T${time}:00+08:00`).toISOString(),
        endsAt: new Date(`2030-10-16T${time}:30+08:00`).toISOString(),
        patient: { name, phone: '0912345678' }
      });
    const served = await serve(page, {
      rows: [
        row('appointment_a', '王美玲', '15:00'),
        row('appointment_b', '陳志豪', '16:00')
      ]
    });
    await login(page, role, {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    if (styled) await showPanel(page, 'overview');
    return served;
  }

  const FIND = '#appointment-status-filter';

  // #864 web-booking-modules-2：別的動作不能讓沒存的備註看起來像已存。
  test('備註打好沒按儲存就按「到診」：字還在、還是沒存，收起來先問', async ({
    page
  }) => {
    const { posted } = await openToday(page);
    const card = page.locator(
      '#today-list [data-appointment-card="appointment_a"]'
    );
    await openCard(card);
    const note = card.locator('.appt-note-input');
    await note.fill('晚到二十分');
    await card.locator('[data-appointment-action="arrive"]').first().click();
    const dialog = page.locator('.confirm-dialog[open]');
    await dialog.locator('button').last().click();
    await expect(page.locator('#status')).toContainText('已記錄到診');
    await expect(note).toHaveValue('晚到二十分');

    await page.keyboard.press('Escape');
    await expect(dialog).toContainText('還沒存的內容');
    await dialog.getByRole('button', { name: '繼續填' }).click();

    // 存好之後（伺服器會去掉後面的空白）就不再問。
    await note.fill('晚到二十分 ');
    await card
      .locator('.notes-form')
      .getByRole('button', { name: '儲存' })
      .click();
    await expect(page.locator('#status')).toContainText('備註已更新');
    await expect(note).toHaveValue('晚到二十分');
    expect(posted.map((item) => item.path.split('/').pop())).toEqual([
      'arrive',
      'notes'
    ]);
    await note.press('Escape');
    await expect(card).not.toHaveClass(/is-open/);
    await expect(dialog).toHaveCount(0);
  });

  test('備註沒存時，取消預約先停下來說明，不會一起丟掉', async ({ page }) => {
    const { posted } = await openToday(page);
    const card = page.locator(
      '#today-list [data-appointment-card="appointment_a"]'
    );
    await openCard(card);
    const note = card.locator('.appt-note-input');
    await note.fill('要輪椅');
    await card.locator('[data-appointment-action="cancel"]').first().click();
    const panel = card.locator('[data-appointment-form="cancel"]');
    await panel.locator('[value="patient"]').check();
    await panel.getByRole('button', { name: '確認取消' }).click();
    await expect(panel.locator('[data-card-error]')).toContainText(
      '備註還沒存'
    );
    await expect(note).toBeFocused();
    expect(posted).toHaveLength(0);
    await card
      .locator('.notes-form')
      .getByRole('button', { name: '儲存' })
      .click();
    await expect(page.locator('#status')).toContainText('備註已更新');
    await panel.getByRole('button', { name: '確認取消' }).click();
    await expect(page.locator('#status')).toContainText('已取消');
    expect(posted.map((item) => item.path.split('/').pop())).toEqual([
      'notes',
      'cancel'
    ]);
  });

  // #864 web-booking-modules-13、r1-web-7
  test('取消與注意的面板：沒選就送出說清楚，關掉再開不留舊的紅字與字數', async ({
    page
  }) => {
    await openToday(page);
    const card = page.locator(
      '#today-list [data-appointment-card="appointment_a"]'
    );
    await openCard(card);
    await card.locator('[data-appointment-action="cancel"]').first().click();
    const panel = card.locator('[data-appointment-form="cancel"]');
    await panel.getByRole('button', { name: '確認取消' }).click();
    const error = panel.locator('[data-card-error]');
    await expect(error).toHaveText('請先選是客人要取消，還是診所要取消。');
    await panel.getByRole('button', { name: '不要取消' }).click();
    await card.locator('[data-appointment-action="cancel"]').first().click();
    await expect(panel).toBeVisible();
    await expect(error).toHaveText('');
  });

  // #864 web-booking-modules-3：收著的卡片再打開，要看得到別人剛寫的備註。
  test('打到一半先收著，別人改了備註：再打開寫出現在的備註，自己打的還在', async ({
    page
  }) => {
    const { rows } = await openToday(page);
    await showPanel(page, 'appointments-section');
    const card = page.locator(
      '#appointments [data-appointment-card="appointment_a"]'
    );
    await openCard(card);
    const note = card.locator('.appt-note-input');
    await note.fill('晚到二十分');
    await page.locator('#appointment-search').fill('陳志豪');
    await expect(card).toHaveCount(0);
    await page.locator('#appointment-search').fill('');
    await expect(card).not.toHaveClass(/is-open/);
    rows[0]!.noteText = '要輪椅';
    rows[0]!.startsAt = new Date('2030-10-16T15:30:00+08:00').toISOString();
    await page.locator('#sync-refresh').click();
    await expect(card).toContainText('15:30');
    await openCard(card);
    await expect(note).toHaveValue('晚到二十分');
    await expect(card.locator('[data-card-updated]')).toHaveText(
      '備註剛被改成「要輪椅」。你打的還沒存，按「儲存」會換掉它。'
    );
  });

  /** 甲打開卡片、打好備註還沒存。 */
  async function typeNote(page: Page) {
    const served = await openToday(page);
    await showPanel(page, 'appointments-section');
    const card = page.locator(
      '#appointments [data-appointment-card="appointment_a"]'
    );
    await openCard(card);
    const note = card.locator('.appt-note-input');
    await note.fill('晚到二十分');
    const save = () =>
      card.getByRole('button', { name: '儲存', exact: true }).click();
    return { ...served, row: served.rows[0]!, card, note, save };
  }

  for (const width of [320, 1280])
    test(`備註存的時候別人剛改過：不蓋掉，打的字留著，選「照我打的存」才換（${width}）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 800 });
      const { row, card, note, save, posted } = await typeNote(page);
      Object.assign(row, { noteText: '要輪椅', noteTags: ['long_distance'] });
      await save();
      await expect(page.locator('#status')).toContainText(
        '備註還沒存：別人剛把備註改成「遠距離、要輪椅」'
      );
      const choice = card.locator('.appt-notes-taken');
      await expect(choice).toContainText('遠距離、要輪椅');
      await expect(choice).toContainText('你打的還在');
      await expect(note).toHaveValue('晚到二十分');
      expect(row.noteText).toBe('要輪椅');

      await choice.getByRole('button', { name: '照我打的存' }).click();
      await expect(page.locator('#status')).toContainText('備註已更新');
      await expect(choice).toHaveCount(0);
      // 存的是自己送出的那一整份，不混進別人勾的標籤。
      expect(row).toMatchObject({ noteText: '晚到二十分', noteTags: [] });
      await expect(
        card.getByRole('button', { name: '儲存', exact: true })
      ).toBeFocused();
      expect(posted.at(-1)!.body.seenNotes).toEqual({
        noteTags: ['long_distance'],
        noteText: '要輪椅'
      });
    });

  test('備註存的時候別人剛改過：選「用別人改的」，不再送出，也不算還沒存', async ({
    page
  }) => {
    const { row, card, note, save, posted } = await typeNote(page);
    row.noteText = '要輪椅';
    await save();
    await card.getByRole('button', { name: '用別人改的' }).click();
    await expect(note).toHaveValue('要輪椅');
    await expect(note).toBeFocused();
    await expect(card.locator('.appt-notes-taken')).toHaveCount(0);
    expect(posted).toHaveLength(1);
    await page.locator('#appointment-search').fill('陳志豪');
    await expect(page.locator('.confirm-dialog[open]')).toHaveCount(0);
    expect(row.noteText).toBe('要輪椅');
  });

  for (const other of [false, true])
    test(`備註存了但沒收到回答，再改幾個字存：${other ? '中間別人改過就問' : '不把自己寫的說成別人改的'}`, async ({
      page
    }) => {
      const { row, card, note, save, posted } = await typeNote(page);
      let lost = true;
      await page.route('**/v1/bookings/appointment_a/notes', (route) => {
        if (!lost) return route.fallback();
        lost = false;
        row.noteText = '晚到二十分';
        return route.abort();
      });
      await save();
      await expect(page.locator('#status')).toContainText('未更新備註');
      if (other) row.noteText = '要輪椅';
      await note.fill('晚到三十分');
      await save();
      if (other) {
        await expect(card.locator('.appt-notes-taken')).toContainText('要輪椅');
        expect(row.noteText).toBe('要輪椅');
        return;
      }
      await expect(page.locator('#status')).toContainText('備註已更新');
      await expect(card.locator('.appt-notes-taken')).toHaveCount(0);
      expect(row.noteText).toBe('晚到三十分');
      expect(posted.at(-1)!.body.seenNotes.noteText).toBe('晚到二十分');
    });

  test('被退回之後卡片收著，備註又被改：再打開只說最新的那一次', async ({
    page
  }) => {
    const { row, card, note, save } = await typeNote(page);
    row.noteText = '要輪椅';
    await save();
    await expect(card.locator('.appt-notes-taken')).toContainText('要輪椅');
    await page.locator('#appointment-search').fill('陳志豪');
    await expect(card).toHaveCount(0);
    await page.locator('#appointment-search').fill('');
    row.noteText = '改坐計程車';
    row.startsAt = new Date('2030-10-16T15:30:00+08:00').toISOString();
    await page.locator('#sync-refresh').click();
    await expect(card).toContainText('15:30');
    await openCard(card);
    await expect(card.locator('[data-card-updated]')).toContainText(
      '改坐計程車'
    );
    await expect(card.locator('.appt-notes-taken')).toHaveCount(0);
    await expect(note).toHaveValue('晚到二十分');

    // 又被改一次才存：只留要選的那一段。
    row.noteText = '家人陪同';
    await save();
    await expect(card.locator('.appt-notes-taken')).toContainText('家人陪同');
    await expect(card.locator('[data-card-updated]')).toBeHidden();
  });

  test('打備註的時候這筆被標到診：備註沒人改，照樣存得進去', async ({
    page
  }) => {
    const { row, card, save } = await typeNote(page);
    row.status = 'arrived';
    await save();
    await expect(page.locator('#status')).toContainText('備註已更新');
    await expect(card.locator('.appt-notes-taken')).toHaveCount(0);
    expect(row.noteText).toBe('晚到二十分');
  });

  test('卡片開著時這筆被取消：備註欄收掉，更正回來又看得到', async ({
    page
  }) => {
    const { rows } = await openToday(page);
    await showPanel(page, 'appointments-section');
    const card = page.locator(
      '#appointments [data-appointment-card="appointment_a"]'
    );
    await openCard(card);
    const notes = card.locator('.appt-notes');
    const refresh = () => page.locator('#sync-refresh').click();
    await expect(notes).toHaveCount(1);
    rows[0]!.status = 'cancelled';
    await refresh();
    await expect(card).toContainText('已取消');
    await expect(card).toHaveClass(/is-open/);
    await expect(notes).toHaveCount(0);

    rows[0]!.status = 'confirmed';
    rows[0]!.noteText = '要輪椅';
    await refresh();
    await expect(notes).toHaveCount(1);
    await expect(card.locator('.appt-note-input')).toHaveValue('要輪椅');
  });

  test('備註沒存就記爽約：說明沒有存；更正回來，備註欄回來，那句收掉', async ({
    page
  }) => {
    const { rows } = await openToday(page, 'admin');
    await page.clock.setFixedTime(new Date('2030-10-16T15:40:00+08:00'));
    for (const [step, status] of [
      ['no-show', 'no_show'],
      ['correct-no-show', 'confirmed']
    ] as const)
      await page.route(`**/v1/bookings/appointment_a/${step}`, (route) => {
        rows[0]!.status = status;
        return route.fulfill({ json: rows[0]! });
      });
    await showPanel(page, 'appointments-section');
    await showPanel(page, 'appointments-section');
    // 只看已約的：記爽約之後，這一列會被篩掉。
    await page.locator(FIND).selectOption('confirmed');
    const card = page.locator(
      '#appointments [data-appointment-card="appointment_a"]'
    );
    const dialog = page.locator('.confirm-dialog[open]');
    await openCard(card);
    await card.locator('.appt-note-input').fill('要輪椅');
    await card.locator('[data-appointment-action="no_show"]').click();
    await dialog.getByRole('button', { name: '標記爽約' }).click();
    await expect(page.locator('#status')).toContainText('已標記爽約');
    await expect(card).toHaveCount(0);
    await page.locator(FIND).selectOption('all');
    await openCard(card);
    const said = card.locator('[data-card-updated]');
    await expect(card.locator('.appt-notes')).toHaveCount(0);
    await expect(said).toContainText('剛才打的備註沒有存');

    await card.locator('[data-appointment-action="correct_no_show"]').click();
    await dialog.locator('select').selectOption('confirmed');
    await dialog.getByRole('button', { name: '下一步' }).click();
    await dialog.locator('select').selectOption('no_show_staff_error');
    await dialog.getByRole('button', { name: '更正爽約' }).click();
    await expect(page.locator('#status')).toContainText(
      '已從爽約改成已約，並留下操作紀錄。'
    );
    await expect(card.locator('.appt-notes')).toHaveCount(1);
    await expect(said).toBeHidden();
  });

  // NO-SHOW-SPLIT-2026-12-23：未到只算已約又超過 30 分鐘的；已到診、還沒按完成的不算。
  test('鈴鐺與今日提醒：超過 30 分鐘沒到才寫「未到」，其餘是「今天還在等的客人」', async ({
    page
  }) => {
    await page.clock.setFixedTime(new Date('2030-10-16T14:00:00+08:00'));
    const row = (id: string, status: string, time: string) =>
      visit(id, {
        status,
        startsAt: new Date(`2030-10-16T${time}:00+08:00`).toISOString(),
        endsAt: new Date(`2030-10-16T${time}:30+08:00`).toISOString(),
        patient: { name: '王美玲', phone: '0912345678' }
      });
    await serve(page, {
      rows: [
        row('appointment_a', 'arrived', '12:00'),
        row('appointment_b', 'confirmed', '13:15'),
        row('appointment_c', 'confirmed', '13:45'),
        row('appointment_d', 'confirmed', '15:00')
      ]
    });
    await login(page, 'front', {
      fresh: true,
      path: '/staff?internalTestBooking=1',
      dailyNotice: true
    });
    const notice = page.getByRole('dialog', { name: '今日提醒' });
    await expect(notice.getByRole('listitem')).toHaveText([
      '今天有 4 筆預約待處理',
      '1 筆未到'
    ]);
    await notice.getByRole('button', { name: '我知道了' }).click();

    await page.locator('#nav-bell').click();
    const bell = (kind: string) =>
      page.locator(`#notification-list [data-bell-kind="${kind}"]`);
    await expect(
      page.locator('#notification-list [data-bell-kind]')
    ).toHaveCount(2);
    await expect(bell('overdue')).toContainText('未到');
    await expect(bell('overdue')).toContainText('1');
    await expect(bell('today')).toContainText('今天還在等的客人');
    await expect(bell('today')).toContainText('2');
  });

  test('「客人自己改期了」只列改期的那一筆，焦點跟過去，也能清除條件', async ({
    page
  }) => {
    const { rows } = await openToday(page);
    rows[1]!.patientRescheduledAt = new Date(
      '2030-10-16T09:00:00+08:00'
    ).toISOString();
    await page.locator('#sync-refresh').click();
    await expect(page.locator('#nav-bell-dot')).toHaveText('1');
    await page.locator('#nav-bell').click();
    await page
      .locator('#notification-list')
      .getByRole('button', { name: '客人自己改期了' })
      .click();
    await expectOnlyPanel(page, 'appointments-section');
    await expect(page.locator(FIND)).toHaveValue('moved');
    const cards = page.locator('#appointments [data-appointment-card]');
    await expect(cards).toHaveCount(1);
    await expect(cards).toContainText('陳志豪');
    await expect(cards.locator('[data-appointment-open]:focus')).toHaveCount(1);
    await expect(page.locator('#notification-popover')).toBeHidden();
    const summary = page.locator('#appointment-result-summary');
    // 只列最近的：件數旁邊就寫明，不讓人以為查得到更早的。
    await expect(summary).toHaveText('找到 1 筆。只列近 3 天內改期的。');
    await page.locator(FIND).selectOption('self');
    await expect(page.locator('#appointments')).toContainText(
      '只列近 3 天內取消的，更早的請選「已取消」。'
    );
    await page.locator(FIND).selectOption('all');
    await expect(summary).toHaveText('找到 2 筆。一週前的只列還沒處理完的。');
  });

  // 清單等樣式下載完才畫；剛登入就按提醒，焦點以前停在標題，不會到那一筆。
  test('清單的樣式還沒下載完就按提醒：載好後焦點在那一筆；先換去別頁就不跳回來', async ({
    page
  }) => {
    let release = () => {};
    const slow = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/workbench-daily*.css', async (route) => {
      await slow;
      await route.continue();
    });
    const { rows } = await openToday(page, 'front', { styled: false });
    rows[1]!.patientRescheduledAt = new Date(
      '2030-10-16T09:00:00+08:00'
    ).toISOString();
    await page.locator('#sync-refresh').click();
    await expect(page.locator('#nav-bell-dot')).toHaveText('1');
    const press = async () => {
      await page.locator('#nav-bell').click();
      await page
        .locator('#notification-list')
        .getByRole('button', { name: '客人自己改期了' })
        .click();
      await expectOnlyPanel(page, 'appointments-section');
    };
    const cards = page.locator('#appointments [data-appointment-card]');
    await press();
    await expect(cards).toHaveCount(0);
    await page.locator('[data-workspace-nav][href="#week-section"]').click();
    release();
    await panelStyled(page, 'appointments-section');
    await expectOnlyPanel(page, 'week-section');
    await expect(page.locator('#appointments-section :focus')).toHaveCount(0);

    // 重新來一次，這次留在那一頁。
    await page.unroute('**/workbench-daily*.css');
    let again = () => {};
    const slower = new Promise<void>((resolve) => (again = resolve));
    await page.route('**/workbench-daily*.css', async (route) => {
      await slower;
      await route.continue();
    });
    await page.goto('/staff?internalTestBooking=1#overview');
    await page.reload();
    await expect(page.locator('#nav-bell-dot')).toHaveText('1');
    await press();
    await expect(cards).toHaveCount(0);
    again();
    await expect(cards).toHaveCount(1);
    await expect(cards.locator('[data-appointment-open]:focus')).toHaveCount(1);
  });

  test('兩種提醒一起看之後，回到找預約看得到「清除條件」', async ({ page }) => {
    const { rows } = await openToday(page);
    rows[1]!.patientRescheduledAt = new Date(
      '2030-10-16T09:00:00+08:00'
    ).toISOString();
    await page.locator('#sync-refresh').click();
    await expect(page.locator('#nav-bell-dot')).toHaveText('1');
    await page.locator('#nav-bell').click();
    await page.locator('#notification-goto').click();
    await expect(page.locator(FIND)).toHaveValue('all');
    await page.locator('#appointment-filter-reset').click();
    await expect(page.locator('#appointment-filter-reset')).toBeHidden();
  });

  test('只有這台瀏覽器有用的更新紀錄與清除測試資料，線上不顯示', async ({
    page
  }) => {
    await serve(page);
    await login(page, 'admin', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await showPanel(page, 'communications-section');
    const panel = page.locator('#communications-section');
    await expect(
      panel.getByRole('heading', { name: '預約頁上的公告' })
    ).toBeVisible();
    await expect(panel.locator('#st-release-title')).toBeHidden();
    await expect(panel.locator('.st-danger')).toBeHidden();
    await expect(page.locator('.environment-note')).not.toHaveAttribute(
      'title'
    );
  });

  test('按「日曆」離開前，沒存的備註與填到一半的預約先問', async ({ page }) => {
    await openToday(page);
    const calendar = page.locator('a[href="/staff?calendarPilot=1"]');
    const ask = page.getByRole('dialog', { name: '離開去看日曆？' });
    // 卡片寫到一半就換頁：先收著，也算沒存。
    const a = page.locator(
      '#today-list [data-appointment-card="appointment_a"]'
    );
    await openCard(a);
    await a.locator('.appt-note-input').fill('請提早到');
    await page.locator('[href="#booking-section"]:visible').first().click();
    await page.locator('#booking-name').fill('林雅婷');
    await calendar.click();
    await expect(ask).toContainText('預約卡片和建立預約有還沒存的內容');
    await ask.getByRole('button', { name: '繼續填' }).click();
    await expect(page.locator('#booking-name')).toHaveValue('林雅婷');
    expect(page.url()).toContain('#booking-section');
    await calendar.click();
    await ask.getByRole('button', { name: '離開' }).click();
    await page.waitForURL('**/staff?calendarPilot=1');
  });

  test('沒有沒存的內容，按「日曆」直接過去', async ({ page }) => {
    await openToday(page);
    const calendar = page.locator('a[href="/staff?calendarPilot=1"]');
    // 只選了一個單選也算填到一半，和「離開這一頁」同一個依據。
    await page.locator('[href="#booking-section"]:visible').first().click();
    await page.locator('#booking-nationality [value="foreign"]').check();
    await calendar.click();
    const ask = page.getByRole('dialog', { name: '離開去看日曆？' });
    await expect(ask).toContainText('建立預約有還沒存的內容');
    await ask.getByRole('button', { name: '繼續填' }).click();
    await page.locator('#booking-leave').click();
    await page.getByRole('button', { name: '清掉並離開' }).click();
    await calendar.click();
    await page.waitForURL('**/staff?calendarPilot=1');
  });

  test('重新整理資料：焦點留在按鈕上，報讀結果；提醒清單每分鐘不搶焦點', async ({
    page
  }) => {
    const { rows } = await openToday(page);
    const refresh = page.locator('#sync-refresh');
    await expect(page.locator('#sync-said')).toBeEmpty();
    await refresh.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#sync-said')).toHaveText('資料更新於 14:00');
    await expect(refresh).toBeFocused();

    rows[1]!.patientRescheduledAt = new Date(
      '2030-10-16T09:00:00+08:00'
    ).toISOString();
    await page.keyboard.press('Enter');
    await expect(page.locator('#nav-bell-dot')).toHaveText('1');
    await page.locator('#nav-bell').click();
    const row = page
      .locator('#notification-list')
      .getByRole('button', { name: '客人自己改期了' });
    await row.focus();
    await page.clock.runFor(61_000);
    await expect(row).toBeFocused();
  });

  test('批次取消有一筆暫時失敗：按「重試」不用再選是誰要取消', async ({
    page
  }) => {
    const { rows } = await openToday(page);
    let tries = 0;
    await page.route('**/v1/bookings/*/cancel', (route) => {
      const id = new URL(route.request().url()).pathname.split('/')[3]!;
      if (id === 'appointment_b' && ++tries === 1)
        return route.fulfill({
          status: 503,
          json: { error: { code: 'SERVICE_UNAVAILABLE' } }
        });
      rows.find((item) => item.appointmentId === id)!.status = 'cancelled';
      return route.fulfill({
        json: { appointmentId: id, status: 'cancelled' }
      });
    });
    await showPanel(page, 'appointments-section');
    await page.locator('#appointment-select-all').check();
    const cancel = page.locator('#appointment-batch-cancel');
    const confirm = page.locator('.confirm-dialog .button-danger');
    await cancel.click();
    await chooseWho(page.locator('#appointment-batch-who'));
    await cancel.click();
    await confirm.click();
    const status = page.locator('#status');
    await expect(status).toContainText('1 筆未處理，仍保持勾選');
    await status.getByRole('button', { name: '重試' }).click();
    await expect(page.locator('#appointment-batch-error')).toBeEmpty();
    await confirm.click();
    await expect(status).toContainText('1 筆已取消並釋放時段。');
  });

  test('確認框開著時，快速鍵不在背後換頁', async ({ page }) => {
    await openToday(page);
    const a = page.locator(
      '#today-list [data-appointment-card="appointment_a"]'
    );
    await a.getByRole('button', { name: '到診 王美玲' }).click();
    await expect(page.locator('.confirm-dialog')).toBeVisible();
    await page.keyboard.press('/');
    await page.keyboard.press('Alt+n');
    await expectOnlyPanel(page, 'overview');
    await expect(page.locator('.confirm-dialog')).toBeVisible();
  });

  test('確認視窗下載失敗：給「重新載入頁面」，不自動重載', async ({ page }) => {
    await page.route('**/modules/confirm-dialog*.js', (route) => route.abort());
    await openToday(page);
    await page
      .locator('#today-list [data-appointment-card="appointment_a"]')
      .getByRole('button', { name: '到診 王美玲' })
      .click();
    await expect(page.locator('#status')).toContainText(
      '確認視窗沒有載入，請重新載入頁面。'
    );
    await page.unroute('**/modules/confirm-dialog*.js');
    const loaded = page.waitForEvent('load');
    await page
      .locator('#status')
      .getByRole('button', { name: '重新載入頁面' })
      .click();
    await loaded;
  });

  test('完成看診等回應時去打別的字：不把人拉到回診頁', async ({ page }) => {
    const { rows } = await openToday(page);
    rows[0]!.status = 'arrived';
    await page.locator('#sync-refresh').click();
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/v1/bookings/appointment_a/complete', async (route) => {
      await held;
      rows[0]!.status = 'completed';
      await route.fulfill({
        json: { appointmentId: 'appointment_a', status: 'completed' }
      });
    });
    await page
      .locator('#today-list [data-appointment-card="appointment_a"]')
      .getByRole('button', { name: '完成看診 王美玲' })
      .click();
    await page
      .getByRole('dialog')
      .locator('.confirm-dialog-actions .button')
      .last()
      .click();
    await expect(page.locator('#status')).toContainText('正在更新預約狀態');
    await page.locator('[href="#booking-section"]:visible').first().click();
    await page.locator('#booking-name').fill('林');
    release();
    await expect(page.locator('#status')).toContainText(
      '回診還沒登錄，請到「回診」頁登錄。'
    );
    await expectOnlyPanel(page, 'booking-section');
    await expect(page.locator('#booking-name')).toBeFocused();
  });

  test('甲的卡片有沒存的備註，按乙的「改期」再選「繼續填」，不會在甲的卡片裡打開改期', async ({
    page
  }) => {
    await openToday(page);
    const today = page.locator('#today-list');
    const a = today.locator('[data-appointment-card="appointment_a"]');
    await openCard(a);
    await a.locator('.appt-note-input').fill('請提早到');
    await today
      .locator('[data-appointment-card="appointment_b"]')
      .getByRole('button', { name: '改期 陳志豪' })
      .click();
    await page
      .getByRole('dialog', { name: '收起來嗎？' })
      .getByRole('button', { name: '繼續填' })
      .click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(a.locator('.appt-note-input')).toHaveValue('請提早到');
    await expect(
      page.locator('form[data-reschedule-form]:visible')
    ).toHaveCount(0);
  });

  test('正在填的時候讀到新資料：更新時間不往前，說明填完後會更新', async ({
    page
  }) => {
    await openToday(page);
    const line = page.locator('#sync-text');
    await showPanel(page, 'appointments-section');
    await expect(line).toHaveText('資料更新於 14:00');
    // 先開始填再撥時鐘：還在路上的更新才不會在 14:05 換上畫面。
    await page.locator('#appointment-search').fill('王');
    await page.clock.setFixedTime(new Date('2030-10-16T14:05:00+08:00'));
    await page.locator('#sync-refresh').dispatchEvent('click');
    await expect(line).toHaveText(
      '有新資料，填完或取消勾選後會更新。資料更新於 14:00'
    );
    await page.locator('#appointment-search').fill('');
    await page.locator('#appointment-search').blur();
    await expect(line).toHaveText('資料更新於 14:05');
  });

  /** 15:40 把王美玲記成爽約；寫入後重讀時段那一次先不回，由呼叫端放行。 */
  async function markNoShowHoldingSlots(
    page: Page,
    rows: { status?: string }[]
  ) {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let written = false;
    let reading = false;
    await page.route('**/v1/slots*', async (route) => {
      if (written && !reading) {
        reading = true;
        await held;
      }
      await route.fallback();
    });
    await page.route('**/v1/bookings/appointment_a/no-show', (route) => {
      written = true;
      rows[0]!.status = 'no_show';
      return route.fulfill({
        json: { appointmentId: 'appointment_a', status: 'no_show' }
      });
    });
    const a = page.locator(
      '#today-list [data-appointment-card="appointment_a"]'
    );
    await openCard(a);
    await a.locator('[data-appointment-action="no_show"]').click();
    await page
      .getByRole('dialog')
      .getByRole('button', { name: '標記爽約' })
      .click();
    await expect.poll(() => reading).toBe(true);
    return { a, release };
  }

  test('記爽約後重讀時段的途中，背景更新等自己的先畫好；新預約之後照樣出現', async ({
    page
  }) => {
    const { rows } = await openToday(page);
    // 爽約要等預約時間過了才能記。
    await page.clock.setFixedTime(new Date('2030-10-16T15:40:00+08:00'));
    const { release } = await markNoShowHoldingSlots(page, rows);
    rows.push({
      ...rows[1]!,
      appointmentId: 'appointment_c',
      slotId: 'slot_appointment_c',
      patientId: 'patient_appointment_c',
      patient: { name: '林雅婷', phone: '0922333444' }
    });
    // 先換上的話，自己剛記的爽約會被當成別人改的（workbench-own-write.spec.ts）。
    const read = page.waitForResponse('**/v1/bookings?*range=upcoming*');
    await page.locator('#sync-refresh').dispatchEvent('click');
    await read;
    const c = page.locator(
      '#today-list [data-appointment-card="appointment_c"]'
    );
    await settle(page);
    await expect(c).toHaveCount(0);
    release();
    await expect(page.locator('#status')).toContainText('已標記爽約');
    await expect(c).toHaveCount(1);
  });

  test('記爽約之前就開始讀的背景更新，晚回來也不會把爽約退回已約', async ({
    page
  }) => {
    const { rows } = await openToday(page);
    await page.clock.setFixedTime(new Date('2030-10-16T15:40:00+08:00'));
    const before = structuredClone(rows);
    let answerOld = () => {};
    const old = new Promise<void>((resolve) => (answerOld = resolve));
    let reads = 0;
    // 第一次更新回的是寫入前的清單；之後的更新都不回。
    await page.route('**/v1/bookings?*', async (route) => {
      const upcoming = route.request().url().includes('range=upcoming');
      if (upcoming) reads += 1;
      if (reads > 1) return;
      await old;
      await route.fulfill({ json: { appointments: upcoming ? before : [] } });
    });
    await page.locator('#sync-refresh').dispatchEvent('click');
    await expect.poll(() => reads).toBeGreaterThan(0);
    const { a, release } = await markNoShowHoldingSlots(page, rows);
    answerOld();
    // 舊的那次讀完後一定會再讀一次清單，或把舊資料換上畫面；兩者都在這之前發生。
    await expect.poll(() => reads).toBeGreaterThan(1);
    release();
    await expect(page.locator('#status')).toContainText('已標記爽約');
    await expect(a).toHaveClass(/st-no_show/);
  });
});

test.describe('櫃台', () => {
  test('看不到「設定」群組，也進不了設定面板', async ({ page }) => {
    await login(page, 'front');
    await expect(page.locator('#workspace-nav-admin')).toBeHidden();
    for (const label of [
      '營業時間',
      '人員與權限',
      '公告與維護',
      '操作紀錄',
      '用量與匯出'
    ])
      await expect(
        page.locator('.workspace-nav a', { hasText: label })
      ).toBeHidden();
    await page.goto('/staff#schedule-section');
    await expectOnlyPanel(page, 'overview');
  });

  test('換成主管後設定群組出現', async ({ page }) => {
    await login(page, 'front');
    await switchRole(page, 'admin');
    await expect(page.locator('#workspace-nav-admin')).toBeVisible();
  });
});

test.describe('手機底部導覽', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('五格、更多面板可用、沒有橫向捲動', async ({ page }) => {
    await login(page);
    const tabs = page.locator('#workspace-navigation a');
    await expect(tabs).toHaveText(['今天', '本週', '回診', '日曆', '更多'], {
      useInnerText: true
    });
    await expect(page.locator('#workspace-navigation')).toBeVisible();

    await page.locator('#workspace-navigation [data-nav-more]').click();
    await expectOnlyPanel(page, 'more-section');
    await expect(
      page.locator('#more-section a[href="#appointments-section"]')
    ).toBeVisible();
    await expect(page.locator('#more-section #logout')).toBeVisible();
    await expect(
      page.locator('#workspace-navigation [data-nav-more]')
    ).toHaveAttribute('aria-current', 'page');

    await page.locator('#more-section a[href="#appointments-section"]').click();
    await expectOnlyPanel(page, 'appointments-section');
    await waitForScrollIdle(page);

    for (const id of ['overview', 'week-section', 'follow-up-section']) {
      await page.locator(`#workspace-navigation a[href="#${id}"]`).click();
      await expectOnlyPanel(page, id);
      const overflow = await page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth
      );
      expect(overflow, `${id} 不可橫向捲動`).toBeLessThanOrEqual(0);
    }
  });

  // 文字放大後選單的字會變兩行、選單變高：頁尾的留白要跟著它，不能寫死。
  test.describe('只放大文字', () => {
    test.use({ isMobile: true });
    for (const text of [160, 200])
      test(`每一個分頁捲到最底，最後的內容都不會被底部選單蓋住（${text}%）`, async ({
        page
      }) => {
        await login(page);
        await onlyText(
          page.locator('main .workspace-section:not([hidden]) .button').first(),
          text
        );
        const covered: string[] = [];
        for (const width of [320, 340, 390]) {
          await page.setViewportSize({ width, height: 700 });
          for (const id of [
            'overview',
            'week-section',
            'follow-up-section',
            'appointments-section',
            'booking-section',
            'case-section',
            'schedule-section',
            'accounts-section',
            'communications-section',
            'audit-section',
            'business-section',
            'more-section'
          ]) {
            await showPanel(page, id);
            await waitForScrollIdle(page);
            const under = await hiddenByMenu(page, 'main');
            if (under > 0) covered.push(`${width}px ${id}：${under}px`);
          }
        }
        expect(covered).toEqual([]);
      });
  });

  test('桌機的網址 #more-section 回到今天', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await login(page);
    await page.goto('/staff#more-section');
    await expectOnlyPanel(page, 'overview');
  });
});
