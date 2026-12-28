import type { Locator, Page } from '@playwright/test';

import { expect, test } from './support/test';
import {
  clickDelete,
  openCardMore,
  STORAGE_KEY,
  chooseCalendarSlot,
  chooseWho,
  openCard,
  openRescheduleFromCard,
  chooseLastCalendarSlot,
  createBooking,
  finishVisit,
  login,
  showPanel,
  markVisitArrived,
  seedAppointmentCopies,
  seedBooked,
  setWorkbenchTime,
  settingsReady,
  showAllAppointments,
  suppressDailyNotice,
  switchRole,
  travelBackToNow,
  travelPastAppointmentStart,
  waitForScrollIdle
} from './support/workbench.js';
import { said, taipeiDay } from './support/followup.js';
import { doubleText } from './support/text-size.js';

// 工作臺的完整生命週期：登入 → 建立 → 到診 → 回診 → 刪除，跑在打包後的產物上。
// 這條路徑同時覆蓋這個 session 新做的兩件事——管理者限定的刪除（含理由彈窗）
// 與登入閘門——確保它們在真瀏覽器裡真的接得起來，而不只是單元測試裡的函式。

/**
 * 確定性地觀察一個瞬間狀態：在動作**之前**掛上 MutationObserver，記錄變更本身，
 * 因此即使狀態只存在一個 tick 也抓得到。回傳期間出現過的按鈕文字。
 */
async function recordLabelsDuring(
  page: Page,
  selector: string,
  act: () => Promise<void>
): Promise<string[]> {
  await page.evaluate((target) => {
    const element = document.querySelector(target);
    if (element === null) throw new Error(`找不到 ${target}`);
    const seen: string[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          const text = node.textContent?.trim();
          if (text !== undefined && text !== '') seen.push(text);
        }
      }
    });
    observer.observe(element, { childList: true, subtree: true });
    Object.assign(window, { __labelSeen: seen, __labelObserver: observer });
  }, selector);

  await act();

  return page.evaluate(() => {
    const scope = window as unknown as {
      __labelSeen: string[];
      __labelObserver: MutationObserver;
    };
    scope.__labelObserver.disconnect();
    return scope.__labelSeen;
  });
}

/** 第一筆合成預約的開始時間（毫秒）。 */
async function firstAppointmentStart(page: Page): Promise<number> {
  return page.evaluate((key) => {
    const state = JSON.parse(window.localStorage.getItem(key) ?? 'null');
    return Date.parse(state.appointments[0].startsAt);
  }, STORAGE_KEY);
}

/** 剛建立那一筆的時間，照畫面的寫法（在明年時前面有年份）。 */
async function newestAppointmentSaid(page: Page): Promise<string> {
  return said(
    await page.evaluate((key) => {
      const state = JSON.parse(window.localStorage.getItem(key) ?? 'null');
      return state.appointments.at(-1).startsAt as string;
    }, STORAGE_KEY)
  );
}

test('工作臺首次載入不下載患者自助管理模組', async ({ page }) => {
  const requests: string[] = [];
  page.on('request', (request) => requests.push(request.url()));
  await page.goto('/staff', { waitUntil: 'load' });
  await expect(page.locator('#login-account')).toBeVisible();
  expect(
    requests.filter((url) =>
      /patient-booking-management(?:\.[a-f0-9]+)?\.js/.test(url)
    )
  ).toEqual([]);
});

// 階段 4：首頁從「功能目錄」改成「情境式指揮中心」。這一組驗的是三條原則本身
// ——零筆不出現、依急迫性排序、全部清空時保持安靜——而不是某一張卡片的文案。
// Every createBooking submit and other below-the-fold click in this file can
// hit the same WebKit race: while a page scroll is still animating, mouseup
// misses the button and the form never submits. `html { scroll-behavior:
// smooth }` is gone (M), but the app's own scrolls stay smooth without reduced
// motion (modules/scroll-motion.js). Reduced motion keeps every scroll instant.
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
});

const FROM_TODAY = '從今天列起，打字可找過去一週的。';

test.describe('營運首頁指揮中心', () => {
  test('沒有待辦時保持安靜，不顯示一排零', async ({ page }) => {
    await login(page);
    await page.goto('/staff#overview');

    // 零筆的待辦不出現：沒有一排零，也沒有空殼。
    await expect(page.locator('#task-list .task-pill')).toHaveCount(0);
    await expect(page.locator('#task-summary')).toHaveText('目前沒有待辦事項');
    // 今天一位都沒有：寫一句大字，不能按；清單不再說一次。
    const next = page.locator('#next-up');
    await expect(next).toContainText(/今天沒有(預約|門診)/);
    await expect(next.locator('a, button')).toHaveCount(0);
    await expect(page.locator('#today-list')).toHaveText('');
  });

  test('待辦依急迫性排序，零筆的不出現', async ({ page }) => {
    await login(page);
    await createBooking(page);
    await showAllAppointments(page);
    // 完成看診會同時產生合法的回診與 Case 待辦；Payroll 仍不進任務模型。
    await finishVisit(page);

    await page.goto('/staff#overview');
    const pills = page.locator('#task-list .task-pill');
    // 膠囊用短標；完整的說法在無障礙名稱裡。
    await expect(pills.first()).toContainText('回診');
    await expect(pills.first()).toHaveAttribute('aria-label', /回診待辦 1/);
    await expect(
      page.locator('#task-list .task-pill', { hasText: '個管' })
    ).toHaveCount(1);

    // 零筆的整顆不該存在。
    await expect(
      page.locator('#task-list .task-pill', { hasText: '客人取消' })
    ).toHaveCount(0);
    // 「要求取消」已拿掉，不再有這一類提醒。
    await expect(page.locator('#task-list')).not.toContainText('要求取消');

    // 每顆膠囊自己帶數字，點了去對應的頁。
    await expect(pills.first().locator('b')).toHaveText('1');
    await expect(pills.first()).toHaveAttribute('href', /^#/);
  });

  test('下一位只看已確認且還沒到的最早一筆', async ({ page }) => {
    await login(page);
    await createBooking(page);
    await showAllAppointments(page);
    // 預約排在第一個可約時段；把時鐘撥到它當天開始前兩小時，今天才有「下一位」。
    await setWorkbenchTime(
      page,
      (await firstAppointmentStart(page)) - 2 * 3_600_000
    );
    await page.goto('/staff#appointments-section');
    await page.goto('/staff#overview');
    await expect(page.locator('#next-up')).toContainText('測試患者甲');
    await expect(page.locator('#next-up .next-up-time strong')).not.toBeEmpty();

    // 到診之後那一筆就不再是「下一位」——它已經不是 confirmed 了。
    await page.goto('/staff#appointments-section');
    await markVisitArrived(page);

    await page.goto('/staff#overview');
    await expect(page.locator('#next-up')).toContainText('今天沒有下一位了');
  });

  test('待辦清單不是 live region，由摘要公告件數', async ({ page }) => {
    await login(page);
    await page.goto('/staff#overview');
    // 整批置換的容器掛 aria-live 會被螢幕閱讀器逐項重唸。全站一致：live 掛在
    // 簡短摘要上。
    await expect(page.locator('#task-list')).not.toHaveAttribute(
      'aria-live',
      /.*/
    );
    await expect(page.locator('#task-summary')).toHaveAttribute(
      'aria-live',
      'polite'
    );
  });
});

test.describe('工作臺深連結還原', () => {
  async function expectWorkspacePanel(page: Page, panelId: string) {
    await expect(page.locator(`#${panelId}`)).toBeVisible();
    await expect(
      page.locator(`[data-workspace-nav][href="#${panelId}"]`)
    ).toHaveAttribute('aria-current', 'page');
  }

  test('重新整理後仍停在 /staff 雜湊工作區', async ({ page }) => {
    await login(page);
    await page.goto('/staff#appointments-section');
    await expectWorkspacePanel(page, 'appointments-section');

    await page.reload();
    await expect(page.locator('#login-view')).toBeHidden();
    await expectWorkspacePanel(page, 'appointments-section');
    expect(new URL(page.url()).hash).toBe('#appointments-section');
  });

  test('上一頁與下一頁還原工作區', async ({ page }) => {
    await login(page);
    await page.goto('/staff#appointments-section');
    await expectWorkspacePanel(page, 'appointments-section');

    await page.locator('[data-workspace-nav][href="#overview"]').click();
    await expectWorkspacePanel(page, 'overview');

    await page.goBack();
    await expectWorkspacePanel(page, 'appointments-section');

    await page.goForward();
    await expectWorkspacePanel(page, 'overview');
  });
});

test.describe('待處理狀態', () => {
  test('送出期間按鈕會換成忙碌文字，且不設 aria-busy', async ({ page }) => {
    await suppressDailyNotice(page);
    await page.goto('/staff');
    await page.locator('#login-account').fill('admin');
    await page.locator('#login-password').fill('beauessence-admin');

    const labels = await recordLabelsDuring(
      page,
      '#login-view button[type="submit"]',
      async () => {
        await page.locator('#login-view button[type="submit"]').click();
        await expect(page.locator('#logout')).toBeVisible();
      }
    );

    // 忙碌文字確實出現過——即使它只存在一瞬間。
    expect(labels).toContain('登入中…');

    // 按鈕不該帶 aria-busy：那是 live region／複合元件的屬性，會把元素自己的
    // 子內容對輔助技術隱藏，等於在忙碌期間讓按鈕失去名稱。狀態改由
    // role="status" 的狀態列公告。
    await expect(page.locator('#status')).toHaveAttribute('role', 'status');
    expect(
      await page.locator('[aria-busy="true"]').count(),
      '不應該有任何元素停在 aria-busy'
    ).toBe(0);
  });

  test('結果清單不是 live region，避免整張表被重唸', async ({ page }) => {
    await login(page);
    await page.goto('/staff#appointments-section');

    // 清單內容整批換掉，若掛 aria-live，螢幕閱讀器會在每次篩選時把整張表逐列
    // 重唸一次。變化由簡短的筆數摘要公告就夠了。
    await expect(page.locator('#appointments')).not.toHaveAttribute(
      'aria-live',
      /.*/
    );
    await expect(page.locator('#appointment-result-summary')).toHaveAttribute(
      'aria-live',
      'polite'
    );
  });
});

test('C-05 員工代建預約畫面提醒口頭告知並提供隱私政策網址', async ({
  page
}) => {
  await login(page);
  await page.goto('/staff#appointments-section');
  await showPanel(page, 'booking-section');
  const note = page.locator('#booking-privacy-note');
  await expect(note).toContainText('口頭告知');
  await expect(note.locator('a')).toHaveAttribute('href', '/privacy');
});

test.describe('櫃台處理清單', () => {
  test('是一人一列的清單，每列只有一顆打開鈕', async ({ page }) => {
    await login(page);
    await createBooking(page);
    await createBooking(page, { name: '測試患者乙', phone: '0922333444' });
    await showAllAppointments(page);

    const rows = page.locator(
      '#appointments ul.appt-list.is-find > li[data-appointment-card]'
    );
    await expect(rows).toHaveCount(2);
    // 按「看這一筆」過來的，那一筆已經打開；先收起來看平常的樣子。
    await page.locator('.is-open button.appt-open').click();
    // 一列一顆有框的「打開」，不再有欄位表頭、處置選單或內嵌動作。
    for (let index = 0; index < 2; index += 1) {
      const open = rows.nth(index).locator('button.appt-open');
      await expect(open).toHaveText('打開');
      await expect(open).toHaveAttribute('aria-expanded', 'false');
    }
    await expect(page.locator('#appointments table')).toHaveCount(0);
    await expect(
      page.locator('#appointments [data-appointment-action]')
    ).toHaveCount(0);

    // 同一欄在每一列的左緣一致，掃描時對得齊。
    const lefts = async (index: number) =>
      rows
        .nth(index)
        .locator('.appt-when, .appt-name-text, .appt-open')
        .evaluateAll((cells) =>
          cells.map((cell) => Math.round(cell.getBoundingClientRect().left))
        );
    expect(await lefts(0)).toEqual(await lefts(1));
  });

  test('手機寬度一列一顆打開鈕，電話寫完整號碼', async ({ page }) => {
    await login(page);
    await createBooking(page);
    await showAllAppointments(page);
    await page.setViewportSize({ width: 390, height: 900 });

    const row = page.locator('#appointments li[data-appointment-card]').first();
    await expect(row.locator('button.appt-open')).toBeVisible();
    await expect(row.locator('.appt-phone')).toBeVisible();
    await expect(row.locator('.appt-phone')).toHaveText(/^\d{10}$/);
    const open = await row.locator('button.appt-open').boundingBox();
    expect(open?.height ?? 0).toBeGreaterThanOrEqual(44);
  });
});

test.describe('排序', () => {
  test('下拉選排序方式，旁邊的鈕切換方向，焦點留在剛按的控制項', async ({
    page
  }) => {
    await login(page);
    await createBooking(page);
    await createBooking(page, { name: '測試患者乙', phone: '0922333444' });
    await showAllAppointments(page);

    const sort = page.locator('#appointment-sort');
    const direction = page.locator('#appointment-sort-direction');
    const names = page.locator('#appointments .appt-name-text');
    // 進場預設依時間、由早到晚。
    await expect(sort).toHaveValue('time');
    await expect(direction).toHaveText('由早到晚');

    await sort.selectOption('patient');
    await expect(sort).toHaveValue('patient');
    await expect(names.first()).toHaveText('測試患者乙');
    // 依客人排沒有早晚。
    await expect(direction).toHaveText('由前到後');

    // 再按方向鈕：換成由後到前，名單反過來。
    await direction.click();
    await expect(direction).toHaveText('由後到前');
    await expect(names.first()).toHaveText('測試患者甲');
    // 重畫不能把焦點打掉，鍵盤使用者才不用每按一次就重新找位置。
    await expect(direction).toBeFocused();
  });
});

test.describe('預約清單分頁', () => {
  test('每頁 20 筆，總數與本頁筆數分開，換頁不保留前頁批次選取', async ({
    page
  }) => {
    await login(page);
    await createBooking(page);
    await seedAppointmentCopies(page, 25);
    await showAllAppointments(page);

    const rows = page.locator('#appointments li[data-appointment-card]');
    const status = page.locator('#appointment-page-status');
    const previous = page.locator('#appointment-page-prev');
    const next = page.locator('#appointment-page-next');

    await expect(rows).toHaveCount(20);
    // 沒打字、沒選狀態時先列今天和之後的：寫出來，才知道以前的怎麼找。
    await expect(page.locator('#appointment-result-summary')).toHaveText(
      `找到 25 筆。${FROM_TODAY}`
    );
    await expect(status).toHaveText('第 1 頁，共 2 頁');
    await expect(previous).toBeDisabled();
    await expect(next).toBeEnabled();

    await page.locator('#appointment-select-all').check();
    await expect(page.locator('#appointment-selection-summary')).toHaveText(
      '本頁已選取 20 筆'
    );

    await next.click();
    await expect(rows).toHaveCount(5);
    await expect(page.locator('#appointment-result-summary')).toHaveText(
      `找到 25 筆。${FROM_TODAY}`
    );
    await expect(status).toHaveText('第 2 頁，共 2 頁');
    await expect(previous).toBeEnabled();
    await expect(next).toBeDisabled();
    // 按到最後一頁，按鈕停用了，焦點落在頁數上；頁數會報讀。
    await expect(status).toBeFocused();
    await expect(status).toHaveAttribute('aria-live', 'polite');
    await expect(page.locator('#appointment-select-all')).not.toBeChecked();
    // 換頁後沒有勾選，底部的批次列也跟著收起來。
    await expect(page.locator('#appointment-batch-bar')).toBeHidden();
  });

  test('篩選、查詢與排序改變後都回到第 1 頁', async ({ page }) => {
    await login(page);
    await createBooking(page);
    await seedAppointmentCopies(page, 25);
    await showAllAppointments(page);

    const status = page.locator('#appointment-page-status');
    const next = page.locator('#appointment-page-next');
    await next.click();
    await expect(status).toHaveText('第 2 頁，共 2 頁');

    await page.locator('#appointment-kind-filter').selectOption('initial');
    await expect(status).toHaveText('第 1 頁，共 2 頁');

    await next.click();
    await page.locator('#appointment-search').fill('測試患者甲');
    await expect(status).toHaveText('第 1 頁，共 2 頁');

    await next.click();
    await page.locator('#appointment-sort').selectOption('patient');
    await expect(status).toHaveText('第 1 頁，共 2 頁');
  });
});

test.describe('櫃台快捷鍵', () => {
  test('/ 聚焦搜尋，Alt+N 只開啟表單並聚焦第一欄', async ({ page }) => {
    await login(page);
    await page.goto('/staff#appointments-section');

    await page.locator('#appointment-sort-direction').focus();
    await page.keyboard.press('/');
    await expect(page.locator('#appointment-search')).toBeFocused();

    // 搜尋框是可編輯欄位；Alt+N 在這裡不能搶走輸入焦點或展開建檔流程。
    await page.keyboard.press('Alt+N');
    await expect(page.locator('#appointment-search')).toBeFocused();
    await expect(page.locator('#booking-section')).toBeHidden();

    await page.locator('#appointment-sort-direction').focus();
    await page.keyboard.press('Alt+N');
    await expect(page.locator('#booking-kind [value="initial"]')).toBeFocused();
    await expect(page.locator('#booking-section')).toBeVisible();
    await expect(page.locator('[data-appointment-card]')).toHaveCount(0);

    // 在 input 裡輸入斜線就是文字，不應重新導覽或移走焦點。
    await page.locator('#booking-name').fill('');
    await page.keyboard.press('/');
    await expect(page.locator('#booking-name')).toHaveValue('/');
    await expect(page.locator('#booking-name')).toBeFocused();
  });

  test('textarea、select 與 contenteditable 內不觸發 Alt+N', async ({
    page
  }) => {
    await login(page);
    await page.goto('/staff#communications-section');
    // 設定頁載入完成前表單是收起來的，focus() 不會等它。
    await expect(page.locator('#announcement-body')).toBeVisible();
    await page.locator('#announcement-body').focus();
    await page.keyboard.press('Alt+N');
    await expect(page.locator('#announcement-body')).toBeFocused();

    await page.goto('/staff#appointments-section');
    await page.locator('#appointment-kind-filter').focus();
    await page.keyboard.press('Alt+N');
    await expect(page.locator('#appointment-kind-filter')).toBeFocused();

    await page.locator('#booking-workflow').evaluate(() => {
      const editable = document.createElement('div');
      editable.id = 'shortcut-contenteditable-test';
      editable.contentEditable = 'true';
      editable.textContent = '測試輸入區';
      document.body.append(editable);
      editable.focus();
    });
    await page.keyboard.press('Alt+N');
    await expect(page.locator('#shortcut-contenteditable-test')).toBeFocused();
    await expect(page.locator('#booking-section')).toBeHidden();
  });
});

test.describe('批次選取與批次操作', () => {
  test('全選在清單外、每列名稱各不相同、狀態不符時停用', async ({ page }) => {
    await login(page);
    await createBooking(page);
    await showAllAppointments(page);

    // 「全選這一頁」在清單上方；底部的批次列沒勾任何一筆時不出現。
    await expect(page.locator('#appointment-select-all')).toBeVisible();
    await expect(page.locator('#appointment-batch-bar')).toBeHidden();

    // 每一列的選取方塊都要有自己的名稱，且帶得出是誰。
    const firstBox = page.locator('[data-appointment-select]').first();
    await expect(firstBox).toHaveAttribute('aria-label', /選取 .+/);

    // 爽約只能在預約開始後記（VISIT-TRANSITION-TIMING-2026-12-02）：還沒開始時，
    // 選了也不能批次標記爽約。
    const batchNoShow = page.locator('#appointment-batch-no-show');
    await firstBox.check();
    await expect(batchNoShow).toBeDisabled();
    // 不能按的寫明原因，報讀也接在按鈕上；能按的「取消預約」沒有。
    const batchCancel = page.locator('#appointment-batch-cancel');
    const why = page.locator('#appointment-batch-why');
    await expect(why).toHaveText('還沒開始的預約不能標記爽約。');
    await expect(batchNoShow).toHaveAccessibleDescription(
      '還沒開始的預約不能標記爽約。'
    );
    await expect(batchCancel).toBeEnabled();
    await expect(batchCancel).toHaveAccessibleDescription('');
    await firstBox.uncheck();
    await expect(page.locator('#appointment-batch-bar')).toBeHidden();
    await travelPastAppointmentStart(
      page,
      page.locator('[data-appointment-card]')
    );
    await firstBox.check();
    await expect(page.locator('#appointment-selection-summary')).toHaveText(
      '本頁已選取 1 筆'
    );
    await expect(batchNoShow).toBeEnabled();
    await expect(why).toBeHidden();
    await expect(batchNoShow).toHaveAccessibleDescription('');

    await page.locator('#appointment-selection-clear').click();
    await expect(page.locator('#appointment-batch-bar')).toBeHidden();
  });

  test('批次標記爽約只動選取的那幾筆，並照實回報筆數', async ({ page }) => {
    await login(page);
    // 兩筆要在同一天：下面會撥過較晚那筆的開始時間，清單只列當天以後的。用最早的
    // 時段，今天只剩一個時段時（平日 19:00–19:30）第二筆會落到下一個門診日，第一筆就不見。
    await createBooking(page, { lastSlot: true });
    await createBooking(page, {
      name: '測試患者乙',
      phone: '0922333444',
      lastSlot: true
    });
    await showAllAppointments(page);
    // 兩筆可能不同天，時鐘撥到後一筆之後前一筆就是昨天的：打字找，才不限今天以後。
    await page.locator('#appointment-search').fill('測試患者');

    const boxes = page.locator('[data-appointment-select]');
    await expect(boxes).toHaveCount(2);
    await travelPastAppointmentStart(
      page,
      page.locator('[data-appointment-card]')
    );

    // 只勾第一筆。
    await boxes.first().check();
    // 部分選取 → 全選方塊是 indeterminate。
    expect(
      await page
        .locator('#appointment-select-all')
        .evaluate((box) => (box as HTMLInputElement).indeterminate)
    ).toBe(true);

    await page.locator('#appointment-batch-no-show').click();
    // 批次確認句寫出是哪一位、哪個時段；關閉鍵是「返回」（N7）。
    const dialog = page.locator('dialog.confirm-dialog');
    await expect(dialog.locator('.confirm-dialog-message')).toContainText(
      /測試患者(甲|乙) .+\d{2}:\d{2}/
    );
    await expect(dialog.locator('.button-secondary')).toHaveText('返回');
    await page.locator('.confirm-dialog button.button-danger').click();

    // 選到的那筆變成「爽約」，另一筆完全沒被動到——批次不該波及沒勾的列。
    await expect(page.locator('#status')).toContainText('1 筆已標記爽約');
    const statuses = page.locator('#appointments .appt-status');
    await expect(statuses.filter({ hasText: '爽約' })).toHaveCount(1);
    await expect(statuses.filter({ hasText: '已約' })).toHaveCount(1);

    // 一起勾：哪一種、幾筆擋住寫清楚，兩顆都接到同一句。
    await page.locator('#appointment-select-all').check();
    const reason = '已標記爽約 1 筆，不能一起取消或標記爽約。';
    await expect(page.locator('#appointment-batch-why')).toHaveText(reason);
    for (const key of ['cancel', 'no-show']) {
      const button = page.locator(`#appointment-batch-${key}`);
      await expect(button).toBeDisabled();
      await expect(button).toHaveAccessibleDescription(reason);
    }
  });
});

// 階段 3 把其餘四區也改成資料表。這一組驗的是「每一張表都照同一套規則做」，
// 而不是逐張重驗欄位內容——欄名會隨營運需求調整，結構規則不會。
test.describe('工作臺其餘資料表', () => {
  // 營業時間畫成一週七列的橫條；每一段報讀得出「週三 12:00–20:00」，沒開的寫「休診」。
  test('營業時間的橫條：七列、每段有完整的報讀文字', async ({ page }) => {
    await login(page);
    await page.goto('/staff#schedule-section');
    await settingsReady(page);
    await expect(page.locator('#schedule-weekly .st-day')).toHaveCount(7);
    await expect(
      page.locator('#schedule-weekly [data-weekly-row]').first()
    ).toHaveAttribute(
      'aria-label',
      /^改週[一二三四五六日] \d\d:\d\d–\d\d:\d\d$/
    );
    await expect(
      page.locator('#schedule-weekly [aria-label="週日 休診"]')
    ).toHaveText('休診');
  });

  test('員工帳號與操作紀錄是一人一列、一事一列', async ({ page }) => {
    await login(page);
    await page.goto('/staff#accounts-section');
    await settingsReady(page);
    await expect(
      page.locator('#account-list [data-account-row]')
    ).not.toHaveCount(0);
    await page.goto('/staff#audit-section');
    await settingsReady(page);
    await expect(
      page.locator('#audit-filter [aria-pressed="true"]')
    ).toHaveText('全部');
  });

  // 設定類頁面的程式與樣式打開那一頁才載入；載入失敗要有「重試」，重試成功後才出現內容。
  for (const [what, pattern] of [
    ['程式', /\/modules\/settings-page(?:\.[a-f0-9]+)?\.js/],
    ['樣式', /\/workbench-settings(?:\.[a-f0-9]+)?\.css/]
  ] as const) {
    test(`設定頁${what}載入失敗會顯示重試，重試後出現內容`, async ({
      page
    }) => {
      await login(page);
      let blocked = true;
      await page.route(pattern, (route) =>
        blocked ? route.abort() : route.continue()
      );
      await page.goto('/staff#schedule-section');
      const retry = page.locator('#schedule-section .settings-note button');
      await expect(retry).toHaveText('重試');
      await expect(page.locator('#schedule-weekly .st-day')).toHaveCount(0);
      await expect(page.locator('#draft-schedule')).toBeHidden();

      blocked = false;
      await retry.click();
      await expect(
        page.locator('#schedule-weekly .st-day').first()
      ).toBeVisible();
      await expect(
        page.locator('#schedule-section .settings-note')
      ).toHaveCount(0);
    });
  }

  // 事件處理在設定頁模組裡，載入後各頁的表單與按鈕都要接得上。
  test('設定頁載入後：公告、帳號、稽核篩選與日曆投影都能操作', async ({
    page
  }) => {
    await login(page);
    await page.goto('/staff#communications-section');
    await page.locator('#announcement-title').fill('週六加診');
    await page.locator('#announcement-body').fill('週六下午加開門診。');
    await page.locator('#announcement-form button[type="submit"]').click();
    await expect(page.locator('#announcement-form-status')).toHaveText(
      '患者公告已儲存。'
    );
    await expect(page.locator('#operations-announcement')).toBeHidden();

    await page.goto('/staff#accounts-section');
    await page.locator('#account-label').fill('測試櫃台');
    await page.locator('#account-form button[type="submit"]').click();
    await expect(page.locator('#account-form-status')).toContainText(
      '帳號「測試櫃台」已建立。'
    );
    await expect(
      page.locator('#account-list [data-account-row]').last()
    ).toContainText('測試櫃台');

    await page.goto('/staff#audit-section');
    await page.locator('[data-audit-filter="governance"]').click();
    await expect(
      page.locator('#audit-events .audit-row').first()
    ).toContainText('建立帳號');
    await page.locator('[data-audit-filter="schedule"]').click();
    await expect(page.locator('#audit-events')).toContainText(
      '沒有符合的紀錄。'
    );
    await page.locator('#audit-section details summary').click();
    await page.locator('#outbox-simulate').click();
    // 還沒有待同步的工作：照原本的失敗文案回報，表示按鈕與訊息都接得上。
    await expect(page.locator('#outbox-form-status')).toHaveText(
      '未能模擬同步：目前沒有待同步的日曆投影工作。'
    );
  });

  test('刪除營業時間草稿的時段前，確認句寫出星期與時間', async ({ page }) => {
    await login(page);
    await page.goto('/staff#schedule-section');
    const remove = page.locator('#draft-schedule [data-remove-weekly]').first();
    const time = (
      await page
        .locator('#draft-schedule [data-weekly-row]')
        .first()
        .innerText()
    ).trim();
    await remove.click();
    const message = page.locator('.confirm-dialog-message');
    await expect(message).toContainText(time);
    await expect(message).toContainText(/星期|週/);
    await page.getByRole('button', { name: '取消' }).click();
  });

  test('刪除日期例外前，確認句寫出完整日期', async ({ page }) => {
    await login(page);
    await page.goto('/staff#schedule-section');
    await page.locator('#exception-date').fill('2030-12-31');
    await page.locator('#exception-kind').selectOption('closed');
    await page.locator('#date-exception-form button[type="submit"]').click();
    await expect(page.locator('#date-exception-form-status')).toContainText(
      '這一天加好了，還沒發布。'
    );
    await page.locator('[data-remove-exception="2030-12-31"]').click();
    await expect(page.locator('.confirm-dialog-message')).toContainText(
      '12月31日（二）'
    );
    await page.getByRole('button', { name: '取消' }).click();
  });

  // C8：會議那一段關掉並發布後，櫃台就約不到；刪除前的確認句寫出日期與時段。
  test('某天某段不開放發布後，那段時間約不到', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2030-01-02T09:00:00+08:00'));
    await login(page);
    const slot = (clock: string) =>
      page.locator(`#slots [data-select-slot="slot_20300104_${clock}"]`);
    const openDay = async () => {
      await page.goto('/staff#appointments-section');
      await showPanel(page, 'booking-section');
      await page.locator('#slots [data-slot-day="2030-01-04"]').click();
    };
    await openDay();
    await expect(slot('1400')).toBeVisible();

    await page.goto('/staff#schedule-section');
    const rows = page.locator('#draft-schedule [data-closure-row]');
    const add = async (date: string, start: string, end: string) => {
      await page.locator('#closure-date').fill(date);
      await page.locator('#closure-start').fill(start);
      await page.locator('#closure-end').fill(end);
      await page.locator('#closure-form button[type="submit"]').click();
    };
    // 昨天那筆在加入下一筆時自動清掉。
    await add('2030-01-01', '14:00', '15:00');
    await expect(rows).toHaveCount(1);
    await add('2030-01-04', '14:00', '15:00');
    await expect(page.locator('#closure-form-status')).toHaveText(
      '這段時間加好了，還沒發布。'
    );
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText('1月4日（五）');
    // 刪除的是點到的那一筆，其他的留著。
    await add('2030-01-04', '17:00', '17:30');
    await expect(rows).toHaveCount(2);
    await rows.nth(1).getByRole('button', { name: '刪除' }).click();
    await page
      .locator('.confirm-dialog')
      .getByRole('button', { name: '刪除' })
      .click();
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText('1月4日（五）');
    await expect(rows).toContainText('14:00–15:00 會議');
    await rows.getByRole('button', { name: '刪除' }).click();
    const message = page.locator('.confirm-dialog-message');
    await expect(message).toContainText('1月4日（五）');
    await expect(message).toContainText('14:00–15:00');
    await page.getByRole('button', { name: '取消' }).click();

    await page.locator('#publish-schedule').click();
    await page.getByRole('button', { name: '發布營業時間' }).click();
    await expect(page.locator('#schedule-dock')).toBeHidden();
    await openDay();
    await expect(slot('1330')).toBeVisible();
    await expect(slot('1400')).toHaveCount(0);
    await expect(slot('1430')).toHaveCount(0);
    await expect(slot('1530')).toBeVisible();
  });

  test('Case UI 可發現且 direct route 可達，Payroll UI 仍不可發現', async ({
    page
  }) => {
    await login(page);
    await expect(
      page.locator('.workspace-nav a[href="#case-section"]')
    ).toHaveCount(1);
    await expect(page.locator('#case-section')).toHaveCount(1);
    await expect(page.locator('#case-assignment-list')).toHaveCount(1);
    await expect(page.locator('#workload-count')).toHaveCount(0);
    await expect(page.locator('#workload')).toHaveCount(0);

    await page.goto('/staff#case-section');
    await expect(page).toHaveURL(/#case-section$/);
    await expect(page.locator('#case-section')).toBeVisible();
    await expect(page.locator('#status')).not.toContainText('權限');
  });

  test('手機寬度下每個工作區都不產生水平捲軸', async ({ page }) => {
    // 迴歸測試：收起來的 thead 原本只設了 clip-path 與 absolute，沒有縮成 1×1，
    // 因此仍以「所有欄名並排」的寬度佔著版面，把個案管理分頁撐出 31px 的水平
    // 捲軸。資料表是分頁內容，responsive.spec.ts 只量得到登入後的預設分頁，
    // 所以這裡逐一切過每一個工作區。
    await login(page);
    await page.setViewportSize({ width: 375, height: 812 });

    for (const panel of [
      '#schedule-section',
      '#case-section',
      '#accounts-section',
      '#audit-section'
    ]) {
      await page.goto(`/staff${panel}`);
      await expect(page.locator(panel)).toBeVisible();
      await settingsReady(page);
      const overflow = await page.evaluate(() => {
        const root = document.documentElement;
        return root.scrollWidth - root.clientWidth;
      });
      expect(overflow, `${panel} 不應該有水平捲軸`).toBeLessThanOrEqual(1);
    }
  });
});

test.describe('工作臺預約生命週期', () => {
  test('動態表單不複製導向目的地並阻止原生提交', async ({ page }) => {
    await login(page);
    await createBooking(page);
    await showAllAppointments(page);
    const form = await openRescheduleFromCard(
      page,
      page.locator('[data-appointment-card]').first()
    );
    await expect(form).toHaveCount(1);
    const result = await form.evaluate((element) => {
      const formElement = element as HTMLFormElement;
      // Stop the delegated business handler while testing native submission.
      const stop = (event: Event) => event.stopPropagation();
      formElement.addEventListener('submit', stop, { once: true });
      const prevented = !element.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true })
      );
      return {
        prevented,
        hasSlot: new FormData(formElement).has('slotId'),
        hasAction: element.hasAttribute('action'),
        hasMarker: element.hasAttribute('data-reschedule-form')
      };
    });
    expect(result).toEqual({
      prevented: true,
      hasSlot: true,
      hasAction: false,
      hasMarker: true
    });
  });

  // F-W12-39：月曆取代只列前 24／60 個的清單，可約範圍最後一天也約得到。
  const lastInitialSlot = (key: string) => {
    const state = JSON.parse(window.localStorage.getItem(key) ?? 'null');
    const last = state.slots
      .filter((slot: { kind: string }) => slot.kind === 'initial')
      .map((slot: { startsAt: string }) => slot.startsAt)
      .sort()
      .at(-1);
    return {
      last,
      booked: state.slots.find(
        (slot: { id: string }) => slot.id === state.appointments.at(-1)?.slotId
      )?.startsAt
    };
  };

  test('代約能約到可約範圍最後一天的最後一個時段', async ({ page }) => {
    await login(page);
    await createBooking(page, { lastSlot: true });
    const { last, booked } = await page.evaluate(lastInitialSlot, STORAGE_KEY);
    expect(last).toBeTruthy();
    expect(booked).toBe(last);
  });

  test('改期能改到可約範圍最後一天的最後一個時段', async ({ page }) => {
    await login(page);
    await createBooking(page);
    await showAllAppointments(page);
    const card = page.locator('[data-appointment-card]').last();
    const form = await openRescheduleFromCard(page, card);
    await chooseWho(form);
    await chooseLastCalendarSlot(form);
    await form.locator('button[type="submit"]').click();
    await expect(page.locator('#status')).toContainText('預約已改期');
    const { last, booked } = await page.evaluate(lastInitialSlot, STORAGE_KEY);
    expect(booked).toBe(last);
  });

  test('改期釋放原時段、占用新時段並留下 audit/outbox', async ({ page }) => {
    await login(page);
    await createBooking(page);
    await showAllAppointments(page);

    const before = await page.evaluate((key) => {
      const state = JSON.parse(window.localStorage.getItem(key) ?? 'null');
      const appointment = state.appointments.at(-1);
      return {
        appointmentId: appointment.id,
        originalSlotId: appointment.slotId,
        auditCount: state.auditEvents.length,
        outboxCount: state.outboxJobs.length
      };
    }, STORAGE_KEY);
    const card = page.locator(
      `[data-appointment-card="${before.appointmentId}"]`
    );
    const form = await openRescheduleFromCard(page, card);
    await chooseWho(form, 'clinic');
    const targetSlotId = await chooseCalendarSlot(form);
    expect(targetSlotId).not.toBe('');
    expect(targetSlotId).not.toBe(before.originalSlotId);
    await form.locator('button[type="submit"]').click();
    // 成功訊息寫出是誰、改到哪個時段（N2）。
    await expect(page.locator('#status')).toContainText(
      '預約已改期：測試患者甲'
    );

    const after = await page.evaluate(
      ({ appointmentId, key, originalSlotId, targetSlotId }) => {
        const state = JSON.parse(window.localStorage.getItem(key) ?? 'null');
        return {
          appointment: state.appointments.find(
            (item) => item.id === appointmentId
          ),
          originalReservation: state.slots.find(
            (item) => item.id === originalSlotId
          )?.reservationId,
          targetReservation: state.slots.find(
            (item) => item.id === targetSlotId
          )?.reservationId,
          auditEvents: state.auditEvents,
          outboxJobs: state.outboxJobs
        };
      },
      {
        appointmentId: before.appointmentId,
        key: STORAGE_KEY,
        originalSlotId: before.originalSlotId,
        targetSlotId
      }
    );

    expect(after.appointment).toMatchObject({
      id: before.appointmentId,
      slotId: targetSlotId,
      status: 'confirmed'
    });
    expect(after.originalReservation).toBeUndefined();
    expect(after.targetReservation).toBe(before.appointmentId);
    expect(after.auditEvents).toHaveLength(before.auditCount + 1);
    expect(after.auditEvents.at(-1)).toMatchObject({
      action: 'appointment_rescheduled',
      appointmentId: before.appointmentId
    });
    expect(after.outboxJobs).toHaveLength(before.outboxCount + 1);
    expect(after.outboxJobs.at(-1)).toMatchObject({
      type: 'calendar_projection_requested',
      appointmentId: before.appointmentId,
      status: 'pending'
    });
  });

  // 列印期間擷取合成表單，驗證螢幕與列印樣式的揭露範圍。
  test('身分證畫面遮罩、列印完整', async ({ page }) => {
    await login(page);
    await createBooking(page);
    await page.evaluate((key) => {
      const state = JSON.parse(window.localStorage.getItem(key) ?? 'null');
      state.patients.at(-1).nationalId = 'A123456789';
      window.localStorage.setItem(key, JSON.stringify(state));
    }, STORAGE_KEY);
    await page.reload();
    await showAllAppointments(page);

    await page.evaluate(() => {
      window.print = () => {
        const sheet = document.querySelector('#intake-print');
        if (sheet === null) throw new Error('找不到初診資料列印區。');
        const capture = sheet.cloneNode(true) as HTMLElement;
        capture.id = 'synthetic-intake-capture';
        document.body.append(capture);
      };
    });

    const card = page.locator('[data-appointment-card]').first();
    await openCard(card);
    await expect(card).toContainText('A*******89');
    await expect(card).not.toContainText('A123456789');
    await card.locator('[data-appointment-action="print_intake"]').click();
    const capture = page.locator('#synthetic-intake-capture');
    const screenId = capture.locator('.intake-screen-only');
    const printId = capture.locator('.intake-print-only');
    await expect(screenId).toHaveText('A*******89');
    await expect(screenId).toBeVisible();
    await expect(printId).toHaveText('A123456789');
    await expect(printId).toHaveCSS('display', 'none');
    await expect(page.locator('#intake-print')).toBeEmpty();
    // 瀏覽器不會說有沒有印出來，不寫「已送出列印」。
    await expect(page.locator('#status')).toHaveText(
      '沒印出來請再按一次「列印到診單」。未填的欄位到診時手寫補齊。'
    );

    await page.emulateMedia({ media: 'print' });
    await expect(screenId).toHaveCSS('display', 'none');
    await expect(printId).toHaveCSS('display', 'inline');
  });

  test('選時段月曆：樣式載入失敗可重試，翻到別的月份就收起原本那天的時段', async ({
    page
  }) => {
    await login(page);
    let failures = 1;
    await page.route('**/slot-calendar*.css', (route) =>
      failures-- > 0 ? route.abort() : route.continue()
    );
    await page.goto('/staff#appointments-section');
    await showPanel(page, 'booking-section');
    const slots = page.locator('#slots');
    await slots.getByRole('button', { name: '重試' }).click();
    await expect(slots.locator('[data-sc-month]')).toBeVisible();

    const month = slots.locator('[data-sc-month]');
    const months = await month.locator('option').count();
    test.skip(months < 2, '可約範圍只落在一個月內，沒有別的月份可以翻');
    await chooseCalendarSlot(slots);
    const picked = await slots.locator('.sc-picked').textContent();
    await expect(slots.locator('[data-select-slot]').first()).toBeVisible();
    await month.selectOption({ index: months - 1 });
    await expect(slots.locator('[data-select-slot]')).toHaveCount(0);
    await expect(slots.locator('.sc-picked')).toHaveText(picked ?? '');
  });

  // 「確認回診」會連續要求畫兩次月曆；樣式還在載入時，第二次不能當作已載好。
  test('從確認回診打開月曆時樣式載入失敗，重試後月曆出現且是回診時段', async ({
    page
  }) => {
    await login(page);
    await createBooking(page);
    await showAllAppointments(page);
    await finishVisit(page);
    const form = page.locator('#follow-up-list [data-follow-up-form]').first();
    await form.locator('select[name="status"]').selectOption('required');
    await form.locator('button[type="submit"]').click();
    await expect(page.locator('#status')).toContainText('回診指示已登錄');
    await showPanel(page, 'appointments-section');
    const card = page.locator('[data-appointment-card]').first();
    await expect(card).toBeVisible();
    // 重新載入讓樣式回到還沒抓過的狀態。
    let failures = 1;
    await page.route('**/slot-calendar*.css', async (route) => {
      if (failures-- > 0) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        await route.abort();
      } else await route.continue();
    });
    await page.goto('/staff#appointments-section');
    await page.reload();
    await showAllAppointments(page);
    await openCard(card);
    await card.locator('[data-follow-up-book]').click();
    const slots = page.locator('#slots');
    await slots.getByRole('button', { name: '重試' }).click();
    await expect(slots.locator('[data-sc-month]')).toBeVisible();
    await expect(slots.locator('.sc')).toHaveCount(1);
    await chooseCalendarSlot(slots);
    // 回診走 15 分與 45 分（初診是整點與半點）。
    await expect(slots.locator('[data-select-slot].is-selected')).toContainText(
      /:(15|45)/
    );
  });

  // 「約回診」會先後要求畫初診、回診兩次月曆。月曆程式還在下載時，兩次誰先等到
  // 不一定；後要求的那一次才算數，否則畫面寫回診、列的卻是初診的時段。
  test('約回診時月曆程式下載得慢，列出來的仍是回診時段', async ({ page }) => {
    // 登入、建立、看診、登錄回診指示這一段畫面，上一條測試走過。
    await seedBooked(page, (state) => {
      const [booked] = state['appointments'];
      booked.status = 'completed';
      state['followUps'] = [
        {
          appointmentId: booked.id,
          patientId: booked.patientId,
          status: 'required',
          decidedAt: booked.createdAt
        }
      ];
    });
    await page.route('**/modules/slot-*.js', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      await route.continue();
    });
    const card = page.locator('[data-appointment-card]').first();
    const slots = page.locator('#slots');
    // 先後顛倒不是每次都發生：重新載入幾次，每次都要是回診時段。
    for (let round = 0; round < 3; round += 1) {
      // 網址每次不同才會整頁重新載入：只差井號的不會。
      await page.goto(`/staff?round=${round}#appointments-section`);
      await showAllAppointments(page);
      await openCard(card);
      await card.locator('[data-follow-up-book]').click();
      await slots.locator('[data-slot-day]:not(.is-empty)').first().click();
      await expect(slots.locator('[data-select-slot]').first()).toHaveText(
        /:(15|45)/
      );
    }
  });

  test('清單樣式下焦點那一天被約滿後，鍵盤仍進得了日期', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await login(page);
    await page.goto('/staff#appointments-section');
    await showPanel(page, 'booking-section');
    await expect(page.locator('#slots [data-sc-month]')).toBeVisible();
    await page.evaluate(async () => {
      const loaded = performance
        .getEntriesByType('resource')
        .find(({ name }) => /slot-calendar[^/]*\.js$/.test(name));
      const { mountSlotCalendar } = (await import(loaded!.name)) as {
        mountSlotCalendar: (
          host: Element,
          options: object
        ) => { update: (next: object) => void };
      };
      const day = (date: string) => ({
        id: date,
        startsAt: `${date}T02:00:00Z`
      });
      const host = document.createElement('div');
      host.id = 'sc-probe';
      document.querySelector('#slots')!.replaceWith(host);
      const calendar = mountSlotCalendar(host, {
        slots: [day('2030-01-10'), day('2030-01-11')],
        onSelect: () => {}
      });
      calendar.update({ slots: [day('2030-01-11')] });
      Object.assign(window, { probe: { calendar, day } });
    });
    const tabbable = page.locator('#sc-probe [data-slot-day][tabindex="0"]');
    await expect(tabbable).toHaveAttribute('data-slot-day', '2030-01-11');
    await expect(tabbable).toBeVisible();

    // 整個月約滿之後又有時段釋出，也要回得來。
    await page.evaluate(() => {
      const { calendar, day } = (
        window as unknown as {
          probe: {
            calendar: { update: (next: object) => void };
            day: (date: string) => object;
          };
        }
      ).probe;
      const around = [day('2029-12-05'), day('2030-02-05')];
      calendar.update({ slots: around });
      calendar.update({ slots: [...around, day('2030-01-20')] });
    });
    await expect(tabbable).toHaveAttribute('data-slot-day', '2030-01-20');

    // 使用者正停在那一天時，焦點跟著換到還有時段的日子，不掉到頁首。
    await tabbable.focus();
    await page.evaluate(() => {
      const { calendar, day } = (
        window as unknown as {
          probe: {
            calendar: { update: (next: object) => void };
            day: (date: string) => object;
          };
        }
      ).probe;
      calendar.update({ slots: [day('2030-01-22')] });
    });
    await expect(tabbable).toHaveAttribute('data-slot-day', '2030-01-22');
    await expect(tabbable).toBeFocused();
    await expect(tabbable).toBeVisible();
  });

  test('回診時段選了可以取消，取消後只登錄回診指示', async ({ page }) => {
    await login(page);
    await createBooking(page);
    await showAllAppointments(page);
    await finishVisit(page);
    const form = page.locator('#follow-up-list [data-follow-up-form]').first();
    await form.locator('select[name="status"]').selectOption('required');
    const host = form.locator('[data-slot-host]');
    const clear = host.getByRole('button', { name: '不約時段' });
    await expect(host.locator('[data-sc-month]')).toBeVisible();
    await expect(clear).toBeHidden();
    await chooseCalendarSlot(host);
    await clear.click();
    await expect(clear).toBeHidden();
    await expect(host.locator('[data-select-slot].is-selected')).toHaveCount(0);
    // 再點一次已選的時段也會取消。
    const chip = host.locator('[data-select-slot]').first();
    await chip.click();
    await expect(clear).toBeVisible();
    await chip.click();
    await expect(clear).toBeHidden();
    await form.locator('button[type="submit"]').click();
    await expect(page.locator('#status')).toContainText('回診指示已登錄');
    await expect(page.locator('#status')).not.toContainText('回診已預約');
  });

  test('約回診時樣式第一次抓不到，按「重試」後客人照樣帶好', async ({
    page
  }) => {
    await login(page);
    await createBooking(page);
    await showAllAppointments(page);
    await finishVisit(page);
    const followUpForm = page
      .locator('#follow-up-list [data-follow-up-form]')
      .first();
    await followUpForm
      .locator('select[name="status"]')
      .selectOption('required');
    await followUpForm.locator('button[type="submit"]').click();
    await expect(page.locator('#status')).toContainText('回診指示已登錄');
    await showPanel(page, 'appointments-section');
    // 重新載入：建立預約那一頁這次還沒打開過。
    await page.reload();
    await showAllAppointments(page);
    const card = page.locator('[data-appointment-card]').first();
    await expect(card).toBeVisible();
    await openCard(card);
    await page.route('**/workbench-booking*.css', (route) => route.abort(), {
      times: 1
    });
    await card.locator('[data-follow-up-book]').click();
    const note = page.locator('#booking-loading');
    await expect(note).toContainText('建立預約目前無法載入');
    await note.getByRole('button', { name: '重試' }).click();
    await expect(page.locator('.booking-known')).toContainText('測試患者甲');
  });

  test('回診電話遮罩與身分變更', async ({ page }) => {
    await login(page);
    await createBooking(page);
    await showAllAppointments(page);
    await finishVisit(page);
    const followUpForm = page
      .locator('#follow-up-list [data-follow-up-form]')
      .first();
    await followUpForm
      .locator('select[name="status"]')
      .selectOption('required');
    await followUpForm.locator('button[type="submit"]').click();
    await expect(page.locator('#status')).toContainText('回診指示已登錄');
    await showPanel(page, 'appointments-section');
    const card = page.locator('[data-appointment-card]').first();
    await expect(card).toBeVisible();
    await openCard(card);
    await card.locator('[data-follow-up-book]').click();

    // 客人、看什麼已經帶好：一張客人卡，姓名電話不用再填。
    const known = page.locator('.booking-known');
    await expect(known).toContainText('測試患者甲');
    await expect(known).toContainText('0912345678');
    await expect(page.locator('#booking-patient')).toBeHidden();
    await expect(
      page.locator('#booking-items [data-booking-item]:checked')
    ).toHaveCount(1);

    // 換一位：回到名單；月曆和其他欄位等選好客人才出現。
    await known.getByRole('button', { name: '換一位' }).click();
    await expect(page.locator('#booking-slot-group')).toBeHidden();
    await expect(page.locator('#booking-dock')).toBeHidden();
    await page.getByRole('button', { name: '幫測試患者甲選回診時間' }).click();
    await expect(known).toBeVisible();
    await page.locator('#booking-notice-channel [value="front_desk"]').check();
    await chooseCalendarSlot(page.locator('#slots'));
    await page.locator('#booking-form button[type="submit"]').click();
    await expect(page.locator('#booking-done')).toContainText(
      /約好了，.+測試患者甲.*回診/
    );
    const patientIds = await page.evaluate((key) => {
      const state = JSON.parse(window.localStorage.getItem(key) ?? 'null');
      return state.appointments.map((item) => item.patientId);
    }, STORAGE_KEY);
    expect(patientIds).toHaveLength(2);
    expect(patientIds[1]).toBe(patientIds[0]);
    // 再建一筆是空白的初診，上一位客人不留著。
    await page.getByRole('button', { name: '再建一筆' }).click();
    await expect(page.locator('#booking-kind [value="initial"]')).toBeChecked();
    await expect(page.locator('#booking-patient')).toBeVisible();
    await expect(page.locator('#booking-phone')).toHaveValue('');
    await expect(page.locator('#booking-items :checked')).toHaveCount(0);
  });

  test('登錄需要回診時可以直接選回診時段並約好', async ({ page }) => {
    await login(page);
    await createBooking(page);
    await showAllAppointments(page);
    await finishVisit(page);
    const form = page.locator('#follow-up-list [data-follow-up-form]').first();
    const picker = form.locator('[data-follow-up-slot]');
    await expect(picker).toBeHidden();
    await form.locator('select[name="status"]').selectOption('required');
    await expect(picker).toBeVisible();
    const slotId = await chooseCalendarSlot(picker);
    // 當場約要先說怎麼告知客人（P22）。
    await form
      .locator('select[name="noticeChannel"]')
      .selectOption('front_desk');
    await form.locator('button[type="submit"]').click();
    await expect(page.locator('#status')).toContainText('回診已預約');
    const saved = await page.evaluate((key) => {
      const state = JSON.parse(window.localStorage.getItem(key) ?? 'null');
      const followUp = state.appointments.at(-1);
      return {
        followUp,
        scheduledId: state.followUps[0].scheduledAppointmentId
      };
    }, STORAGE_KEY);
    expect(saved.followUp).toMatchObject({
      slotId,
      bookingKind: 'follow_up'
    });
    expect(saved.scheduledId).toBe(saved.followUp.id);
  });

  // 自己的寫入只放過回診決定；別人改的備註跟著讀回來時要提醒並換上最新內容，否則按
  // 「儲存」會洗掉別人寫的（審查 12/18）。另一個分頁的寫入以直接改合成狀態模擬。
  test('卡片開著時別人改了備註：在回診頁登錄後切回，卡片提醒並換成最新備註', async ({
    page
  }) => {
    await login(page);
    await createBooking(page);
    await showAllAppointments(page);
    const card = page.locator('[data-appointment-card]').first();
    const id = await card.getAttribute('data-appointment-card');
    await finishVisit(page, card);
    await expect(card).toHaveClass(/is-open/);

    await page.evaluate(
      ({ key, id }) => {
        const state = JSON.parse(window.localStorage.getItem(key) ?? 'null');
        state.appointments.find(
          (item: { id: string }) => item.id === id
        ).noteText = '別人剛寫的備註';
        window.localStorage.setItem(key, JSON.stringify(state));
      },
      { key: STORAGE_KEY, id }
    );
    const followUpForm = page
      .locator('#follow-up-list [data-follow-up-form]')
      .first();
    await followUpForm
      .locator('select[name="status"]')
      .selectOption('required');
    await followUpForm.locator('button[type="submit"]').click();
    await expect(page.locator('#status')).toContainText('回診指示已登錄');

    await showPanel(page, 'appointments-section');
    const reopened = page.locator(`[data-appointment-card="${id ?? ''}"]`);
    await expect(reopened.locator('[data-card-updated]')).toHaveText(
      '這筆預約剛被別人改過，已更新成最新的內容。'
    );
    await expect(reopened.locator('[name="noteText"]')).toHaveValue(
      '別人剛寫的備註'
    );
  });

  test('登入→建立→到診→回診→刪除', async ({ page }) => {
    await login(page);
    await createBooking(page);
    await showAllAppointments(page);

    const card = page.locator('[data-appointment-card]').first();
    await expect(card).toBeVisible();
    await expect(card).toContainText('已約');

    // 到診再完成看診：confirmed → arrived → completed；確認彈窗依動作改文案。
    await finishVisit(page, card);
    await expect(page.locator('[data-appointment-card]').first()).toContainText(
      '已完成'
    );

    // 回診：完成到診後於逐筆回診確認記錄「需要回診」；表單就在同一頁，不需重載。
    const followUpForm = page
      .locator('#follow-up-list [data-follow-up-form]')
      .first();
    await expect(followUpForm).toBeVisible();
    await followUpForm
      .locator('select[name="status"]')
      .selectOption('required');
    // 需要回診不必當場填日期／時間；空白目標即「尚未排期」。
    await followUpForm.locator('button[type="submit"]').click();
    await expect(page.locator('#status')).toContainText('回診指示已登錄');

    // 存檔後在卡片裡出現「回診」動作；這一筆還是同一列，沒有另開一種卡片。
    await showPanel(page, 'appointments-section');
    const followUpCard = page.locator('[data-appointment-card]').first();
    await openCard(followUpCard);
    // 卡片從看診時就開著；回診是在回診頁自己登錄的，切回來不能說「被別人改過」
    // （畫面驗收 12/18）。
    await expect(followUpCard.locator('[data-card-updated]')).toBeHidden();
    await expect(followUpCard.locator('[data-follow-up-book]')).toBeVisible();

    // 不用回診：回診需求撤銷、日曆提醒移除，但**已完成的到診紀錄要留著**。
    // 卡片按鈕、確認框與訊息都說「不用回診」，不混「取消回診」「不需回診」。
    await followUpCard.locator('[data-follow-up-cancel]').click();
    const notNeeded = page.locator('.confirm-dialog');
    // 標題說清楚要確認什麼（盲測 12/18）；工作臺上改不回要回診，確定鈕維持紅色。
    await expect(notNeeded).toContainText('改為不用回診？');
    // 內文不重問一次，也不用會被拆成「會一／併移除」的「一併」（畫面驗收 12/18）。
    await expect(notNeeded).not.toContainText('確定這位客人不用回診');
    await expect(notNeeded).toContainText(
      '日曆上的回診提醒也會移除，已完成的到診紀錄仍會保留。'
    );
    const confirmNotNeeded = notNeeded.getByRole('button', {
      name: '改為不用回診'
    });
    await expect(confirmNotNeeded).toHaveClass(/button-danger/);
    await confirmNotNeeded.click();
    // 手機上一行放得下，不會只剩兩個字掉到第二行。
    await expect(page.locator('#status')).toContainText(
      '已改為不用回診，日曆提醒已移除。'
    );
    await expect(
      page.locator('[data-appointment-card] [data-follow-up-book]')
    ).toHaveCount(0);

    const completedRow = page.locator('[data-appointment-card]').first();
    await expect(completedRow).toContainText('已完成');

    // 刪除（管理者限定）仍在，列在卡片動作的最後。
    await openCard(completedRow);
    await clickDelete(completedRow);
    const dialog = page.locator('.confirm-dialog');
    await expect(dialog.locator('.confirm-dialog-reason')).toBeVisible();
    await dialog.locator('select').selectOption('wrong_patient');
    await dialog.locator('button.button-danger').click();

    // 刪除後清單不再有任何預約卡。
    await expect(page.locator('[data-appointment-card]')).toHaveCount(0);
  });

  test('櫃台帳號看不到刪除入口', async ({ page }) => {
    // 先以管理者建立一筆，再以櫃台登入檢查刪除入口缺席。
    await login(page);
    await createBooking(page);
    await page.locator('#logout').click();

    await expect(page.locator('#login-view')).toBeVisible();
    await page.locator('#login-account').fill('front');
    await page.locator('#login-password').fill('beauessence-front');
    await page.locator('#login-view button[type="submit"]').click();
    await expect(page.locator('#logout')).toBeVisible();

    await page.goto('/staff#appointments-section');
    await showAllAppointments(page);
    const card = page.locator('[data-appointment-card]').first();
    await expect(card).toBeVisible();
    // 展開卡片也沒有刪除項。
    await openCard(card);
    await expect(
      card.locator('[data-appointment-action="delete"]')
    ).toHaveCount(0);
  });
});

// T2-WB-01 — 工作臺回饋狀態。分類依現行合成架構，不發明假 loading／假拒絕頁。
//
// | 狀態 | 判定 |
// | empty | ENFORCED：清單用 `.empty-state`，首頁零待辦保持安靜 |
// | loading | 清單拉取 NOT_APPLICABLE（localStorage 同步）；控制項 pending 與
// |         | `#cal-pilot-boot-status` 為 ENFORCED |
// | success | ENFORCED：`#status[role=status]` 公告結果 |
// | permission denied | ENFORCED：無權限動作不渲染；受限 hash 走 `#status`，沒有專用拒絕頁 |
test.describe('T2-WB-01 工作臺回饋狀態', () => {
  test('empty：今日無預約時顯示 empty-state', async ({ page }) => {
    await login(page);
    await page.goto('/staff#appointments-section');
    const empty = page.locator('#appointments .empty-state');
    await expect(empty).toBeVisible();
    await expect(empty).toContainText('沒有符合條件的預約');
    await expect(page.locator('[data-appointment-card]')).toHaveCount(0);
    // 今天頁沒有預約時由上面那句大字說；看別天時清單用同一種空狀態，說明是沒預約還是沒開門診。
    await page.goto('/staff#overview');
    await expect(page.locator('#next-up')).toContainText(/今天沒有(預約|門診)/);
    await page.locator('#today-next').click();
    await expect(page.locator('#today-list .empty-state')).toContainText(
      /這天沒有(預約|門診)/
    );
  });

  test('loading：預約清單沒有獨立載入骨架', async ({ page }) => {
    await login(page);
    await page.goto('/staff#appointments-section');
    await expect(page.locator('html')).toHaveClass(/synthetic-workbench-ready/);
    await expect(page.locator('#cal-pilot-boot-status')).toBeHidden();
    await expect(page.locator('#appointments [aria-busy]')).toHaveCount(0);
    await expect(page.locator('#appointments')).not.toContainText('載入中');
  });

  test('success：建立預約後留在本頁寫結果，焦點移過去報讀', async ({
    page
  }) => {
    await login(page);
    await createBooking(page, { stay: true });
    const done = page.locator('#booking-done');
    await expect(done).toBeFocused();
    const when = await newestAppointmentSaid(page);
    await expect(done).toHaveAccessibleName(
      new RegExp(
        `^${when.slice(-5)} ?約好了，${when.slice(0, -5)} ?測試患者甲 ?初診 `
      )
    );
    await expect(page.locator('#booking-form')).toBeHidden();
    await expect(page.locator('#booking-leave')).toBeHidden();
    await expect(page.locator('#status')).toHaveText('');
  });

  for (const width of [390, 1280]) {
    test(`切換工作區後，上一個動作的成功訊息不再留在狀態列（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await login(page);
      // 登入成功訊息是先設 hash 才寫入，不能被後到的 hashchange 清掉。
      await expect(page.locator('#status')).toContainText('已登入為');
      await page.evaluate(() => {
        window.location.hash =
          window.location.hash === '#appointments-section'
            ? 'overview'
            : 'appointments-section';
      });
      await expect(page.locator('#status')).toHaveText('');
    });
  }

  test('卡片沒存的備註：換篩選、換頁面都先留著，再打開同一筆就接回來', async ({
    page
  }) => {
    await login(page);
    await createBooking(page);
    await showAllAppointments(page);
    const card = page.locator('[data-appointment-card]').first();
    const note = card.locator('input[name="noteText"]');
    const status = page.locator('#status');
    await openCard(card);
    await note.fill('下次提醒帶健保卡');
    await page.locator('#appointment-status-filter').selectOption('completed');
    await expect(page.locator('[data-appointment-card]')).toHaveCount(0);
    await expect(status).toContainText('還有沒存的內容，先幫你留著');
    await page.locator('#appointment-status-filter').selectOption('all');
    await openCard(card);
    await expect(note).toHaveValue('下次提醒帶健保卡');
    // 換到別的工作區再回來也一樣。
    await page.evaluate(() => {
      window.location.hash = 'overview';
    });
    await expect(status).toContainText('還有沒存的內容，先幫你留著');
    await page.evaluate(() => {
      window.location.hash = 'appointments-section';
    });
    await openCard(card);
    await expect(note).toHaveValue('下次提醒帶健保卡');
    // 沒動過的卡片照常收掉，不說話。
    await card.locator('[data-notes-form] button[type="submit"]').click();
    await expect(status).toContainText('備註');
    await page.locator('#appointment-status-filter').selectOption('completed');
    await expect(page.locator('[data-appointment-card]')).toHaveCount(0);
    await expect(status).not.toContainText('還有沒存的內容');
  });

  // 提示黏在頂端：捲完才出現的話，標題會被推到提示底下。
  for (const reducedMotion of ['no-preference', 'reduce'] as const) {
    test(`卡片還沒存就換到「今天」，提示不蓋住標題（${reducedMotion}）`, async ({
      page
    }) => {
      await page.emulateMedia({ reducedMotion });
      await page.setViewportSize({ width: 1024, height: 768 });
      await login(page);
      await createBooking(page);
      await seedAppointmentCopies(page, 12);
      await page.reload();
      await showAllAppointments(page);
      const card = page.locator('[data-appointment-card]').last();
      await openCard(card);
      await card.locator('input[name="noteText"]').fill('下次提醒帶健保卡');
      await page.locator('[data-workspace-nav][href="#overview"]').click();
      const status = page.locator('#status');
      await expect(status).toContainText('先幫你留著');
      await waitForScrollIdle(page);
      expect(
        await page
          .locator('#overview')
          .evaluate(
            (element) =>
              element.getBoundingClientRect().top -
              document.querySelector('#status')!.getBoundingClientRect().bottom
          )
      ).toBeGreaterThanOrEqual(0);
    });
  }

  for (const width of [1280, 390, 320]) {
    test(`強制色彩模式：未勾的備註標籤不畫勾、已勾的畫勾，勾不貼邊框與字、字不換行（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ forcedColors: 'active' });
      await login(page);
      await createBooking(page);
      await showAllAppointments(page);
      const card = page.locator('[data-appointment-card]').first();
      await openCard(card);
      const tag = card.locator('.appt-tags-pick .tag-option').first();
      const mark = () =>
        tag.evaluate((el) => {
          const s = getComputedStyle(el, '::before');
          return {
            content: s.content,
            visibility: s.visibility,
            width: s.borderBottomWidth,
            color: s.borderBottomColor
          };
        });
      // 標籤寬度（文字位置）在勾選前後不能動。
      const textLeft = () =>
        tag.evaluate((el) => {
          const node = [...el.childNodes].find(
            (n) => n.nodeType === Node.TEXT_NODE && n.textContent?.trim()
          ) as Text;
          const range = document.createRange();
          range.selectNodeContents(node);
          return (
            range.getBoundingClientRect().left - el.getBoundingClientRect().left
          );
        });
      const before = await textLeft();
      // 強制色彩會換掉作者設的邊框色，所以未勾時不能靠透明邊框藏勾。
      expect((await mark()).content).toBe('none');
      await tag.click();
      const checked = await mark();
      expect(checked).toMatchObject({ visibility: 'visible', width: '2px' });
      expect(checked.content).not.toBe('none');
      expect(checked.color).not.toBe('rgba(0, 0, 0, 0)');
      // 勾（旋轉 45°，取外接範圍）離標籤內側左緣與文字都要有空隙。
      // 偽元素不吃全域的 border-box，寬高要自己加上右、下邊框。
      const gaps = await tag.evaluate((el) => {
        const s = getComputedStyle(el, '::before');
        const tagBox = el.getBoundingClientRect();
        const w = parseFloat(s.width) + parseFloat(s.borderRightWidth);
        const h = parseFloat(s.height) + parseFloat(s.borderBottomWidth);
        const half = (w + h) / (2 * Math.SQRT2);
        const node = [...el.childNodes].find(
          (n) => n.nodeType === Node.TEXT_NODE && n.textContent?.trim()
        ) as Text;
        const range = document.createRange();
        range.selectNodeContents(node);
        const text = range.getBoundingClientRect();
        // left、top 從邊框內側算起；字的上緣扣掉行內留白的四分之一。
        const centreY = parseFloat(s.top) + h / 2;
        const inner =
          tagBox.top + parseFloat(getComputedStyle(el).borderTopWidth);
        return {
          toBorder: Math.min(
            el.clientWidth - (parseFloat(s.left) + w / 2 + half),
            centreY - half
          ),
          toText: text.top + text.height / 4 - inner - (centreY + half),
          lines: range.getClientRects().length
        };
      });
      // 勾在右上角，寬度多少都一樣：離邊框、離字都有空隙。
      expect(gaps.toBorder).toBeGreaterThanOrEqual(2.5);
      expect(gaps.toText).toBeGreaterThanOrEqual(0.5);
      expect(gaps.lines).toBe(1);
      expect(Math.abs((await textLeft()) - before)).toBeLessThan(1);
    });
  }

  test('強制色彩模式：錯誤驚嘆號用邊框畫、跟系統文字色，成功勾也在', async ({
    page
  }) => {
    await page.emulateMedia({ forcedColors: 'active' });
    await login(page);
    // 漸層會被強制色彩丟掉，保住它又會留著作者的紅色；邊框會被系統重新上色。
    const probe = await page.evaluate(() => {
      const make = (html: string) => {
        const host = document.createElement('div');
        host.innerHTML = html;
        document.body.append(host);
        return host.firstElementChild as Element;
      };
      const read = (el: Element) => {
        const s = getComputedStyle(el, '::before');
        return {
          image: s.backgroundImage,
          topStyle: s.borderTopStyle,
          topWidth: parseFloat(s.borderTopWidth),
          topColor: s.borderTopColor,
          text: getComputedStyle(el).color,
          border: s.borderBottomStyle + ' ' + s.borderBottomWidth,
          gapToText: parseFloat(s.marginRight)
        };
      };
      return {
        fieldError: read(make('<p class="field-error">合成錯誤</p>')),
        statusError: read(
          make('<p class="form-status" data-state="error">合成錯誤</p>')
        ),
        statusOk: read(
          make('<p class="form-status" data-state="success">合成成功</p>')
        )
      };
    });
    for (const mark of [probe.fieldError, probe.statusError]) {
      expect(mark.image).toBe('none');
      expect(mark.topStyle).toBe('solid');
      expect(mark.topWidth).toBeGreaterThan(0);
      expect(mark.topColor).toBe(mark.text);
    }
    expect(probe.statusOk.border).toBe('solid 2px');
    expect(probe.statusOk.gapToText).toBeGreaterThanOrEqual(8);
  });

  test('「今天」清單把客人改到別天：卡片不當成沒存，再打開不會留著改期面板', async ({
    page
  }) => {
    await login(page);
    await createBooking(page);
    const appointment = await page.evaluate(
      (key) =>
        JSON.parse(window.localStorage.getItem(key) ?? 'null').appointments.at(
          -1
        ) as { id: string; startsAt: string },
      STORAGE_KEY
    );
    await page.goto('/staff#appointments-section');
    await page.locator('#appointment-status-filter').selectOption('today');
    await setWorkbenchTime(page, Date.parse(appointment.startsAt) - 3_600_000);
    const card = page.locator(`[data-appointment-card="${appointment.id}"]`);
    const status = page.locator('#status');
    const form = await openRescheduleFromCard(page, card);
    await chooseWho(form);
    await chooseLastCalendarSlot(form);
    await form.locator('button[type="submit"]').click();
    await expect(status).toContainText('預約已改期');
    await expect(card).toHaveCount(0);
    await expect(status).not.toContainText('還有沒存的內容');

    await showAllAppointments(page);
    await openCard(card);
    await expect(card.locator('form[data-reschedule-form]')).toBeHidden();
    await expect(status).not.toContainText('還有沒存的內容');
  });

  test('permission denied：不渲染無權限動作，受限 hash 走狀態列', async ({
    page
  }) => {
    await login(page);
    await createBooking(page);
    await switchRole(page, 'front');
    await page.goto('/staff#appointments-section');
    await showAllAppointments(page);
    const card = page.locator('[data-appointment-card]').first();
    await openCard(card);
    await expect(
      card.locator('[data-appointment-action="cancel"]')
    ).toBeVisible();
    await expect(
      page.locator('[data-appointment-action="delete"]')
    ).toHaveCount(0);
    await page.goto('/staff#accounts-section');
    await expect(page).toHaveURL(/#overview$/);
    await expect(page.locator('#status')).toContainText('沒有權限');
    await expect(page.locator('#permission-denied')).toHaveCount(0);
  });
});

// F-1201-09／web-workbench-3-8：C1 線上工作臺的登出。合成帳密登入在 C1 不可露出，
// 登出後的登入只走 CAL-PILOT 的 Google 登入，那要靠重新載入開機才掛得上。
// 這裡把 C1 主機名稱整個 route 到本機 dist，/v1 全部是合成 stub。
test.describe('C1 線上登出', () => {
  const C1 = 'https://beauessence-clinic-stg-c1a01.web.app';

  async function openC1Workbench(page: Page) {
    // 與 playwright.config 的 webServer 同一個位址（換埠時跟著走）。
    const LOCAL = String(test.info().project.use.baseURL);
    const server = { deleteStatus: 503, sessionEnded: false };
    await suppressDailyNotice(page);
    await page.addInitScript(() => {
      if (sessionStorage.getItem('e2eSeeded') !== null) return;
      sessionStorage.setItem('e2eSeeded', '1');
      sessionStorage.setItem('calPilotCsrf', 'csrf_c1_test');
      sessionStorage.setItem('calPilotRole', 'manager');
    });
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== C1) {
        await route.abort();
        return;
      }
      if (!url.pathname.startsWith('/v1/')) {
        try {
          const response = await route.fetch({
            url: `${LOCAL}${url.pathname}${url.search}`,
            // 沿用的連線可能剛好被本機伺服器關掉；只重試連線中斷，不看狀態碼。
            maxRetries: 2
          });
          await route.fulfill({ response });
        } catch (error) {
          // 登出會重新載入頁面：還在路上的靜態檔請求被瀏覽器取消後，fulfill
          // 會丟 "disposed"、fetch 可能丟 ECONNRESET；測試已結束時 fetch 丟
          // "Test ended."。請求已不存在，沒有東西可回；其他錯誤照常丟出，
          // 不遮掉真正的失敗。
          if (
            !/disposed|ECONNRESET|has been closed|Test ended/.test(
              String(error)
            )
          )
            throw error;
        }
        return;
      }
      const method = route.request().method();
      const json = (body: unknown, status = 200) =>
        route.fulfill({ status, json: body });
      if (url.pathname === '/v1/calendar-session/client-config')
        return json({
          apiKey: 'test-api-key',
          authDomain: 'example.invalid',
          projectId: 'test-project',
          appId: 'test-app-id'
        });
      if (url.pathname === '/v1/calendar-session/me')
        return server.sessionEnded ||
          route.request().headers()['x-csrf-token'] !== 'csrf_c1_test'
          ? json({ error: { code: 'AUTHENTICATION_REQUIRED' } }, 401)
          : json({ actorId: 'opaque_c1_manager', actorRole: 'manager' });
      if (url.pathname === '/v1/calendar-session' && method === 'DELETE') {
        if (server.deleteStatus === 200) server.sessionEnded = true;
        return json(
          server.deleteStatus === 200
            ? { signedOut: true }
            : { error: { code: 'SERVICE_UNAVAILABLE', message: '合成失敗' } },
          server.deleteStatus
        );
      }
      if (url.pathname === '/v1/slots') return json({ slots: [] });
      if (url.pathname === '/v1/schedule')
        return json({
          publishedVersion: 1,
          publishedAt: '2030-01-01T00:00:00.000Z',
          schedule: null
        });
      // 真伺服器在工作階段結束後，員工清單回 401。
      if (url.pathname === '/v1/bookings' && method === 'GET')
        return server.sessionEnded
          ? json({ error: { code: 'UNAUTHENTICATED' } }, 401)
          : json({ appointments: [] });
      return json({}, 404);
    });
    await page.goto(`${C1}/staff#overview`);
    await expect(page.locator('.app-shell')).toBeVisible();
    return server;
  }

  async function logout(page: Page) {
    // 手機上帳號區在「更多」面板裡。
    const more = page.locator('[data-nav-more]');
    if (await more.isVisible()) await more.click();
    await page.locator('#logout').click();
  }

  const recoveryPanel = (page: Page) =>
    page.getByRole('main', { name: '登出未完成' });

  const googleLogin = (page: Page) =>
    page.getByRole('button', { name: '用 Google 帳號登入' });

  // F-W12-41：同一帳號在別處登出後，這台的下一個請求回 401；先前登入頁與主畫面
  // 都被藏起來，整頁空白。同一個人接著填的流程在 session-resume.spec.ts；這裡 Google 連不上，
  // 說明卡留著。
  test('登入後請求收到 401 時顯示「請重新登入」卡片，主畫面拿掉', async ({
    page
  }) => {
    await page.addInitScript(() => {
      if (sessionStorage.getItem('e2eGoogle') !== null) return;
      sessionStorage.setItem('e2eGoogle', '1');
      localStorage.setItem(
        'firebase:authUser:test-api-key:calendar-pilot',
        JSON.stringify({
          uid: 'opaque_c1_manager',
          emailVerified: true,
          isAnonymous: false,
          providerData: [],
          stsTokenManager: {
            refreshToken: 'synthetic-refresh',
            accessToken: 'synthetic',
            expirationTime: Date.now() + 3_600_000
          }
        })
      );
    });
    const server = await openC1Workbench(page);
    server.sessionEnded = true;
    // 開著的確認框掛在 body；卡片出現時要一起收掉，不能蓋住它。
    await page.evaluate(() => {
      const dialog = document.createElement('dialog');
      document.body.append(dialog);
      dialog.showModal();
    });
    await page.locator('#sync-refresh').dispatchEvent('click');
    const card = page.getByRole('main', { name: '請重新登入' });
    await expect(card).toBeVisible();
    await expect(card).toContainText(
      '10 分鐘內用同一個帳號重新登入，可以接著填剛才的內容。'
    );
    await expect(card).toContainText('現在連不上，請確認網路後再按一次。');
    await expect(
      card.getByRole('heading', { name: '請重新登入' })
    ).toBeFocused();
    await expect(page.locator('.app-shell')).toHaveCount(0);
    await expect(page.locator('dialog')).toHaveCount(0);
    await expect(page.locator('#login-form')).toBeHidden();
    // 選錯 Google 帳號時說明卡出現後才自動登出；登出途中的閘門重畫不能再插一張
    // 「登出未完成」。
    await page.evaluate(async () => {
      sessionStorage.setItem('calPilotOut', '1');
      const loaded = performance
        .getEntriesByType('resource')
        .find(({ name }) => name.includes('calendar-pilot-authority'));
      const authority = (await import(loaded!.name)) as {
        invalidateCalendarPilotAuthority: () => void;
      };
      authority.invalidateCalendarPilotAuthority();
      sessionStorage.removeItem('calPilotOut');
    });
    await expect(recoveryPanel(page)).toBeHidden();
    await expect(card).toBeVisible();
    await expect(
      card.getByRole('button', { name: '重新登入，接著填' })
    ).toBeDisabled();
    await card.getByRole('button', { name: '不接著填' }).click();
    await expect(googleLogin(page)).toBeVisible();
    await expect(card).toBeHidden();
  });

  // 這台電腦已經沒有 Google 登入：認不出是不是同一個人，直接回到登入畫面。
  test('登入後請求收到 401、這台也沒有 Google 登入：清掉，回到登入畫面', async ({
    page
  }) => {
    const server = await openC1Workbench(page);
    server.sessionEnded = true;
    await page.locator('#sync-refresh').dispatchEvent('click');
    await expect(googleLogin(page)).toBeVisible();
    await expect(page.locator('.app-shell')).toBeHidden();
  });

  // 登入有效、但第一次讀資料失敗，或有開機檔下載不到：先前整頁空白，沒有原因也沒有
  // 按鈕（#863 web-workbench-1）。
  const bootFailed = (page: Page) =>
    page.getByRole('main', { name: '工作臺打不開' });

  for (const width of [320, 375, 1280])
    test(`第一次讀資料回 503 時說明原因，按「重新載入」就回來（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 700 });
      await openC1Workbench(page);
      const slots = '**/v1/slots*';
      await page.route(slots, (route) =>
        route.fulfill({
          status: 503,
          json: { error: { code: 'SERVICE_UNAVAILABLE' } }
        })
      );
      await page.reload();
      const card = bootFailed(page);
      await expect(card.getByRole('alert')).toHaveText(
        '讀不到資料，可能是網路或系統不穩。請按「重新載入」；一直不行請找主管。',
        { timeout: 20_000 }
      );
      await expect(page.locator('.app-shell')).toBeHidden();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth)
      ).toBeLessThanOrEqual(width);

      await page.unroute(slots);
      await card.getByRole('button', { name: '重新載入' }).click();
      await expect(page.locator('.app-shell')).toBeVisible();
      await expect(card).toHaveCount(0);
    });

  for (const file of ['online-panels', 'consultant-ui', 'workbench-sync'])
    test(`開機檔 ${file} 下載不到時說明原因，不留空白頁`, async ({ page }) => {
      await openC1Workbench(page);
      await page.route(`**/modules/${file}*.js`, (route) => route.abort());
      await page.reload();
      const card = bootFailed(page);
      await expect(card.getByRole('alert')).toContainText(
        '沒有載入完成，可能是網路不穩。'
      );
      await expect(
        card.getByRole('button', { name: '重新載入' })
      ).toBeVisible();
    });

  // 每種開機失敗都剛好一則說明：不疊兩則，也不能一則都沒有。
  const explanations = (page: Page) =>
    page.locator(
      'body > :is(.login-view, .app-shell, .calendar-pilot-root, #cal-pilot-boot-status, p[role="alert"]):visible'
    );
  const CONFIG = '**/v1/calendar-session/client-config';
  const denied = { status: 401, code: 'AUTHENTICATION_REQUIRED' };
  const down = { status: 503, code: 'SERVICE_UNAVAILABLE' };
  const failWith = (page: Page, url: string, { status, code }: typeof down) =>
    page.route(url, (route) =>
      route.fulfill({ status, json: { error: { code } } })
    );

  test('沒登入時打開工作臺，不會先閃過「工作臺打不開」再換成登入頁', async ({
    page
  }) => {
    await openC1Workbench(page);
    await page.evaluate(() => {
      sessionStorage.clear();
      sessionStorage.setItem('e2eSeeded', '1');
    });
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(CONFIG, async (route) => {
      await held;
      await route.fallback();
    });
    await failWith(page, '**/v1/slots*', denied);
    const read = page.waitForResponse('**/v1/slots*');
    await page.reload();
    await read;
    // 外框藏著時，開機失敗的原因也寫在 #status：等到它代表失敗處理已經跑過。
    await expect(page.locator('#status')).not.toHaveText(/^\s*(正在.*)?$/);
    await expect(bootFailed(page)).toHaveCount(0);
    await expect(explanations(page)).toHaveCount(1);
    await expect(page.locator('#cal-pilot-boot-status')).toHaveText(
      '正在讀取工作臺資料…'
    );
    release();
    await expect(googleLogin(page)).toBeVisible();
    await expect(explanations(page)).toHaveCount(1);
  });

  test('登入確認後，第一次讀資料才回 401：請人重新登入，不留空白頁', async ({
    page
  }) => {
    await openC1Workbench(page);
    await page.route('**/v1/slots*', async (route) => {
      await expect(page.locator('html')).toHaveClass(
        /synthetic-workbench-ready/
      );
      await route.fulfill({
        status: 401,
        json: { error: { code: 'AUTHENTICATION_REQUIRED' } }
      });
    });
    await page.reload();
    const card = page.getByRole('main', { name: '請重新登入' });
    await expect(card).toBeVisible();
    await expect(bootFailed(page)).toHaveCount(0);
    await expect(explanations(page)).toHaveCount(1);
  });

  for (const [name, reads, text] of [
    ['讀資料也失敗', down, '讀不到資料，可能是網路或系統不穩。'],
    ['讀資料回 401', denied, '工作臺打不開，請檢查網路後重新整理']
  ] as const)
    test(`登入服務連不上、${name}：只留一則說明和一顆重新載入的按鈕`, async ({
      page
    }) => {
      await openC1Workbench(page);
      await failWith(page, CONFIG, down);
      await failWith(page, '**/v1/slots*', reads);
      await page.reload();
      await expect(explanations(page).filter({ hasText: text })).toBeVisible({
        timeout: 20_000
      });
      await expect(explanations(page)).toHaveCount(1);
      await expect(
        explanations(page).getByRole('button', { name: /^重新(載入|整理)$/ })
      ).toBeVisible();
      // 按鈕自己一行，不黏在說明後面。
      const [textBottom, button] = await explanations(page).evaluate((box) => {
        const range = document.createRange();
        const lead = document
          .createTreeWalker(box, NodeFilter.SHOW_TEXT)
          .nextNode()!;
        range.selectNodeContents(lead);
        return [
          range.getBoundingClientRect().bottom,
          box.querySelector('button')!.getBoundingClientRect().top
        ];
      });
      expect(button).toBeGreaterThan(textBottom);
    });

  test('登入元件下載不到、讀資料也失敗：只留一則說明', async ({ page }) => {
    await openC1Workbench(page);
    await page.route('**/calendar-pilot-client*.js', (route) => route.abort());
    await failWith(page, '**/v1/slots*', down);
    await page.reload();
    await expect(bootFailed(page)).toBeVisible({ timeout: 20_000 });
    await expect(explanations(page)).toHaveCount(1);
  });

  test('讀資料失敗時，登入畫面與登出未完成不會被「工作臺打不開」蓋住', async ({
    page
  }) => {
    await openC1Workbench(page);
    let failed = 0;
    await page.route('**/v1/slots*', (route) => {
      failed += 1;
      return route.fulfill({ status: 400, json: {} });
    });
    await page.evaluate(() => sessionStorage.setItem('calPilotOut', '1'));
    await page.reload();
    await expect(recoveryPanel(page)).toBeVisible();
    await expect(bootFailed(page)).toHaveCount(0);

    await page.evaluate(() => sessionStorage.clear());
    await page.evaluate(() => sessionStorage.setItem('e2eSeeded', '1'));
    failed = 0;
    await page.reload();
    await expect(googleLogin(page)).toBeVisible();
    await expect.poll(() => failed).toBeGreaterThan(0);
    await expect(bootFailed(page)).toBeHidden();
  });

  for (const viewport of [
    { width: 320, height: 640 },
    { width: 390, height: 664 },
    { width: 1280, height: 800 }
  ]) {
    test(`登出成功後不需手動重新整理就回到登入畫面（${viewport.width}px）`, async ({
      page
    }) => {
      await page.setViewportSize(viewport);
      const server = await openC1Workbench(page);
      server.deleteStatus = 200;
      await logout(page);
      await expect(googleLogin(page)).toBeVisible();
      await expect(page.locator('#login-form')).toBeHidden();
    });

    test(`登出失敗留在可重試的畫面，重新整理後仍可重試（${viewport.width}px）`, async ({
      page
    }) => {
      await page.setViewportSize(viewport);
      const server = await openC1Workbench(page);
      await logout(page);
      const recovery = recoveryPanel(page);
      await expect(recovery).toBeVisible();
      await expect(recovery.getByRole('alert')).toContainText(
        '登出還沒完成，請按重試登出'
      );
      const retry = recovery.getByRole('button', { name: '重試登出' });
      await expect(retry).toBeFocused();
      await expect(page.locator('#login-form')).toBeHidden();
      await expect(page.locator('.app-shell')).toBeHidden();

      await page.reload();
      await expect(recovery).toBeVisible();
      await expect(googleLogin(page)).toHaveCount(0);
      // 重新整理後的入口也要說怎麼停用帳號（SIGNOUT-CLEAR-ON-FAILURE-2026-12-21）。
      await expect(recovery.getByRole('alert')).toContainText(
        '手機遺失或離職，請通知主管，主管會請維護者停用帳號。'
      );

      // 重試仍失敗：原因要由失敗處理寫進看得到、會播報的入口 alert，不是被
      // 隱藏的 #status。先換成哨兵文字，才證明得了失敗處理真的寫入了原因。
      const reason = recovery.getByRole('alert');
      await reason.evaluate((node) => {
        node.textContent = 'E2E_SENTINEL';
      });
      const retryButton = recovery.getByRole('button', { name: '重試登出' });
      await retryButton.click();
      await expect(reason).toBeVisible();
      await expect(reason).toHaveText(
        '登出還沒完成，請按重試登出；完成前請留在這台電腦。手機遺失或離職，請通知主管，主管會請維護者停用帳號。'
      );
      await expect(retryButton).toBeFocused();
      // 文字沒變時螢幕閱讀器不一定重唸；按鈕的描述保證聚焦時連同原因一起唸。
      await expect(retryButton).toHaveAccessibleDescription(
        '登出還沒完成，請按重試登出；完成前請留在這台電腦。手機遺失或離職，請通知主管，主管會請維護者停用帳號。'
      );

      server.deleteStatus = 200;
      await recovery.getByRole('button', { name: '重試登出' }).click();
      await expect(googleLogin(page)).toBeVisible();
      await expect(recovery).toHaveCount(0);
    });

    test(`重試時登出模組載不到，提示是中文而不是瀏覽器原文（${viewport.width}px）`, async ({
      page
    }) => {
      await page.setViewportSize(viewport);
      await openC1Workbench(page);
      await logout(page);
      const recovery = recoveryPanel(page);
      await expect(recovery).toBeVisible();
      await page.reload();
      await expect(recovery).toBeVisible();
      await page.route('**/modules/pilot-google-totp-session*.js', (route) =>
        route.abort()
      );
      await recovery.getByRole('button', { name: '重試登出' }).click();
      // 鎖住時 #status 在隱藏的工作臺裡；原因要寫進看得到的入口 alert，
      // 而且是中文，不是瀏覽器的英文原文（S-1）。
      const alert = recovery.getByRole('alert');
      await expect(alert).toBeVisible();
      await expect(alert).toHaveText('登出功能目前無法載入，請稍後再試。');
      await expect(alert).not.toContainText(/[A-Za-z]{4,}/);
      await expect(
        recovery.getByRole('button', { name: '重試登出' })
      ).toBeFocused();
    });
  }
});

// E2b：確認框、選單、對話框。手機優先，三個寬度在 Chromium 與 WebKit 都跑。
test.describe('E2b 確認框、選單與對話框', () => {
  for (const width of [320, 390, 600]) {
    test(`卡片：打開、Esc 收起、焦點回到打開鈕、不超出視窗，危險項目排最後（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await login(page);
      await createBooking(page);
      // 第二列：量展開的卡片有沒有蓋住它（seedAppointmentCopies 會重新載入）。
      await seedAppointmentCopies(page, 2);
      await showAllAppointments(page);
      const cards = page.locator('[data-appointment-card]');
      await expect(cards).toHaveCount(2);
      const first = cards.first();
      const open = first.locator('button.appt-open');

      // 鍵盤打開（Enter）、Esc 收起，焦點回到打開鈕。
      await open.focus();
      await page.keyboard.press('Enter');
      await expect(first).toHaveClass(/is-open/);
      await expect(open).toHaveAttribute('aria-expanded', 'true');
      const detail = first.locator('.appt-detail');
      await expect(detail).toBeVisible();

      // 卡片在正常排版流裡，把下一列往下推，不蓋住它。
      const detailBottom = await detail.evaluate(
        (element) => element.getBoundingClientRect().bottom
      );
      const nextTop = await cards
        .nth(1)
        .evaluate((element) => element.getBoundingClientRect().top);
      expect(detailBottom).toBeLessThanOrEqual(nextTop);
      const box = await detail.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(width);

      // 危險處置排在最後；刪除收在「更多」裡，不和「取消預約」排在一起。
      const labels = await detail
        .locator('[data-card-actions] .appt-card-btn')
        .allTextContents();
      expect(labels.slice(-4)).toEqual([
        '爽約',
        '取消預約',
        '更多',
        '刪除紀錄'
      ]);
      const remove = detail.locator('[data-appointment-action="delete"]');
      await expect(remove).toBeHidden();
      await openCardMore(first);
      await expect(remove).toBeVisible();
      const removeBox = (await remove.boundingBox())!;
      const cancelBox = (await detail
        .locator('[data-appointment-action="cancel"]')
        .boundingBox())!;
      expect(removeBox.y).toBeGreaterThan(cancelBox.y + cancelBox.height);
      // 展開時頁面不被撐出橫向捲動。
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth
        )
      ).toBeLessThanOrEqual(1);
      await page.keyboard.press('Escape');
      await expect(first).not.toHaveClass(/is-open/);
      await expect(open).toHaveAttribute('aria-expanded', 'false');
      await expect(open).toBeFocused();

      // 一次只展開一張：打開第二列，第一列自己收起。
      await open.click();
      await expect(first).toHaveClass(/is-open/);
      await cards.nth(1).locator('button.appt-open').click();
      await expect(cards.nth(1)).toHaveClass(/is-open/);
      await expect(first).not.toHaveClass(/is-open/);

      // 選改期：面板在卡片裡打開，不另開頁。
      await cards.nth(1).locator('[data-card-reschedule]').click();
      await expect(
        cards.nth(1).locator('[data-reschedule-form]')
      ).toBeVisible();
    });

    test(`到診確認寫出患者與時段，開著時背景不捲；還沒到當天先說明（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 700 });
      await login(page);
      await createBooking(page, { name: '測試患者丙' });
      await showAllAppointments(page);
      const card = page.locator('[data-appointment-card]').first();
      await openCard(card);
      const arrive = card.locator('[data-appointment-action="arrive"]');
      const dialog = page.locator('dialog.confirm-dialog');

      // VISIT-TRANSITION-TIMING-2026-12-02：撥到預約前兩天，到診不可記；按鈕標成停用，
      // 按下只說明原因、不開確認框。
      const startsAt = await page.evaluate(
        (key) =>
          JSON.parse(
            window.localStorage.getItem(key) ?? 'null'
          ).appointments.at(-1).startsAt as string,
        STORAGE_KEY
      );
      await setWorkbenchTime(page, Date.parse(startsAt) - 2 * 86_400_000);
      await expect(arrive).toHaveAttribute('aria-disabled', 'true');
      // P3：原因直接寫在按鈕旁，手機沒有滑鼠停留的提示。
      const arriveHint = card.locator('.visit-not-due-hint[id$="-arrive"]');
      await expect(arriveHint).toBeVisible();
      await expect(arriveHint).toHaveText('看診當天才能記到診。');
      // aria-disabled 的按鈕仍可按（按了才看得到原因）；Playwright 預設會等它變成
      // 可按，所以這一下用 force。
      await arrive.click({ force: true });
      await expect(page.locator('#status')).toHaveText(
        /^測試患者丙 .+\d{2}:\d{2}：看診當天才能記到診。$/
      );
      await expect(dialog).toBeHidden();

      await setWorkbenchTime(page, Date.parse(startsAt) + 60_000);
      await expect(arrive).not.toHaveAttribute('aria-disabled');
      await expect(arriveHint).toHaveCount(0);
      await arrive.click();
      await expect(dialog).toBeVisible();
      // D9、workbench-5：標題寫動作，問句寫患者與時段，關閉鍵是「返回」。
      await expect(dialog.locator('.confirm-dialog-title')).toHaveText(
        '記錄到診？'
      );
      await expect(dialog.locator('.confirm-dialog-message')).toContainText(
        /測試患者丙 .+\d{2}:\d{2}/
      );
      await expect(dialog.locator('.button-secondary')).toHaveText('返回');
      // 共用對話框規則：頁面不捲、框高不超過可見高；手機靠上（workbench-A8、booking-A11）。
      expect(
        await page.evaluate(
          () => getComputedStyle(document.documentElement).overflowY
        )
      ).toBe('hidden');
      // 不保留捲軸槽：桌機上會讓遮罩少 15px、對話框偏左（E2b 第三輪 #5）。
      expect(
        await page.evaluate(
          () =>
            getComputedStyle(document.documentElement).getPropertyValue(
              'scrollbar-gutter'
            ) || 'auto'
        )
      ).toBe('auto');
      const box = await dialog.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.y + box!.height).toBeLessThanOrEqual(700);
      expect(box!.y).toBeLessThanOrEqual(32);
      await dialog.locator('.button-secondary').click();
      await expect(dialog).toBeHidden();
      expect(
        await page.evaluate(
          () => getComputedStyle(document.documentElement).overflowY
        )
      ).not.toBe('hidden');
    });

    test(`取消預約的確認鍵與關閉鍵不再都叫「取消」（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await login(page);
      await createBooking(page);
      await showAllAppointments(page);
      const card = page.locator('[data-appointment-card]').first();
      await openCard(card);
      await card.locator('[data-appointment-action="cancel"]').click();
      const panel = card.locator('[data-appointment-form="cancel"]');
      await expect(panel).toBeVisible();
      // 漏選「是誰要取消的」不能送出，說明寫在面板裡。
      await panel.locator('button[type="submit"]').click();
      await expect(panel.locator('[data-card-error]')).toContainText(
        '請先選是客人要取消，還是診所要取消'
      );
      // 關閉鍵寫「不要取消」，不再與送出鍵同名。
      await expect(panel.locator('[data-card-panel-close]')).toHaveText(
        '不要取消'
      );
      await panel.locator('[data-card-panel-close]').click();
      await expect(panel).toBeHidden();
      await expect(card).toContainText('已約');
      await card.locator('[data-appointment-action="cancel"]').click();
      await chooseWho(panel, 'clinic');
      await expect(panel.locator('button[type="submit"]')).toHaveText(
        '確認取消'
      );
      await panel.locator('[data-card-panel-close]').click();

      const dialog = page.locator('dialog.confirm-dialog');
      // 刪除理由不預選；漏選時框內有中文說明與 aria-invalid，不關框（#6、#8）。
      await clickDelete(card);
      const reason = dialog.locator('.confirm-dialog-reason select');
      await expect(reason).toHaveValue('');
      await dialog.locator('.button-danger').click();
      await expect(dialog).toBeVisible();
      await expect(reason).toHaveAttribute('aria-invalid', 'true');
      // 說明在 label 外，用 aria-describedby 連到 select，不併進它的名稱（N-b）。
      const reasonError = dialog.locator('.field-error');
      await expect(reasonError).toContainText('請選擇刪除理由。');
      await expect(
        dialog.locator('.confirm-dialog-reason .field-error')
      ).toHaveCount(0);
      await expect(reason).toHaveAttribute(
        'aria-describedby',
        'confirm-dialog-reason-error'
      );
      // ⚠ 是 aria-hidden，描述只有那句話（E2b 第四輪 #5）。
      await expect(reason).toHaveAccessibleDescription('請選擇刪除理由。');
      await expect(reason).not.toHaveAccessibleName(/請選擇刪除理由。/);
      await reason.selectOption({ index: 1 });
      await expect(reason).not.toHaveAttribute('aria-invalid');
      await expect(reason).not.toHaveAttribute('aria-describedby');
      await expect(reasonError).toBeHidden();
      await dialog.locator('.button-secondary').click();
      await expect(dialog).toBeHidden();
    });

    test(`建立預約後焦點在結果訊息、週切換鍵 44px、更多面板有帳號區（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await login(page);
      await createBooking(page, { stay: true });
      // workbench-A1：表單收起後焦點不掉到 body，結果看得到，日期和時間不從中間斷開。
      const done = page.locator('#booking-done');
      await expect(done).toBeFocused();
      await expect(done).toBeInViewport({ ratio: 1 });
      const lead = done.locator('.next-up-lead');
      await expect(lead).toHaveText(
        `約好了，${(await newestAppointmentSaid(page)).slice(0, -5)}`
      );
      const broken = await lead.locator('.nowrap').evaluate((element) => {
        const text = element.firstChild as Text;
        const top = (index: number) => {
          const range = document.createRange();
          range.setStart(text, index);
          range.setEnd(text, index + 1);
          return range.getBoundingClientRect().top;
        };
        return [...text.data.matchAll(/\d+月\d+日（.）/g)].some(
          (match) =>
            Math.abs(
              top(match.index) - top(match.index + match[0].length - 1)
            ) > 2
        );
      });
      expect(broken).toBe(false);
      // 捲動與焦點定位讓出黏在頂端的訊息的實際高度（E2b 第三輪 #2）。
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              parseFloat(
                getComputedStyle(document.documentElement).scrollPaddingTop
              ) - document.getElementById('status')!.offsetHeight
          )
        )
        .toBeGreaterThanOrEqual(0);

      // workbench-13：上一週／下一週至少 44×44。
      await showPanel(page, 'week-section');
      for (const id of ['#week-prev', '#week-next']) {
        const size = await page.locator(id).boundingBox();
        expect(size!.width).toBeGreaterThanOrEqual(44);
        expect(size!.height).toBeGreaterThanOrEqual(44);
      }

      // F-1201-16、workbench-A2：帳號區在手機的「更多」面板裡（以前是設定選單），
      // 登出排在最後；換主題不會讓面板消失。
      await page.locator('[data-nav-more]').click();
      await expect(page.locator('#more-section')).toBeVisible();
      await expect(
        page.locator('#topbar-tools .topbar-actions > *').last()
      ).toHaveId('logout');
      await expect(page.locator('#logout')).toBeVisible();
      await page.locator('#theme-picker').selectOption('warm');
      await expect(page.locator('#more-section')).toBeVisible();
    });
  }

  test('回診表單剛出現就按儲存，焦點留在漏填的醫師指示', async ({ page }) => {
    await login(page);
    await createBooking(page);
    await showAllAppointments(page);
    // 表單一出現就送出：這時頁面還在等版面停下來，還沒把焦點帶進表單。
    await page.evaluate(() => {
      const submit = () => {
        const button = document.querySelector<HTMLButtonElement>(
          '#follow-up-list [data-follow-up-form] button[type="submit"]'
        );
        if (button === null) requestAnimationFrame(submit);
        else button.click();
      };
      submit();
    });
    await finishVisit(page);
    const status = page
      .locator('#follow-up-list [data-follow-up-form]')
      .first()
      .locator('select[name="status"]');
    await expect(status).toHaveAttribute('aria-invalid', 'true');
    // 等版面最多 30 格；等過這段時間再看焦點，才看得出有沒有被搶走。
    await page.evaluate(async () => {
      for (let frame = 0; frame < 40; frame += 1)
        await new Promise((done) => requestAnimationFrame(done));
    });
    await expect(status).toBeFocused();
  });

  for (const width of [390, 1280]) {
    test(`回診表單不預選醫師指示，不選不能存（D10、N4，${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await login(page);
      await createBooking(page);
      await showAllAppointments(page);
      await finishVisit(page);
      const form = page
        .locator('#follow-up-list [data-follow-up-form]')
        .first();
      const status = form.locator('select[name="status"]');
      await expect(status).toHaveValue('');
      const decisions = () =>
        page.evaluate(
          (key) =>
            JSON.parse(window.localStorage.getItem(key) ?? 'null').followUps
              .length as number,
          STORAGE_KEY
        );
      const before = await decisions();
      await form.locator('button[type="submit"]').click();
      expect(
        await status.evaluate(
          (select) => (select as HTMLSelectElement).validity.valueMissing
        )
      ).toBe(true);
      // 頁內的中文說明與 aria-invalid，不靠瀏覽器（可能是英文）的提示（#8）。
      await expect(status).toHaveAttribute('aria-invalid', 'true');
      await expect(status).toBeFocused();
      await expect(
        form.locator('.follow-up-status .field-error')
      ).toContainText('請選擇醫師指示。');
      // 說明在 label 外，用 aria-describedby 連到欄位，不併進欄位名稱（N-b）；⚠ 是
      // aria-hidden，描述只有那句話（E2b 第四輪 #5）。
      await expect(form.locator('label .field-error')).toHaveCount(0);
      const errorId = await form
        .locator('.follow-up-status .field-error')
        .getAttribute('id');
      expect(errorId).not.toBeNull();
      await expect(status).toHaveAttribute('aria-describedby', errorId!);
      await expect(status).toHaveAccessibleDescription('請選擇醫師指示。');
      await expect(status).not.toHaveAccessibleName(/請選擇醫師指示。/);
      // 說明和欄位在同一個欄位容器裡：左緣和下拉對齊、排在它正下方，間距大於聚焦框
      // 外擴的 6px；下拉和同列的病歷號碼輸入框上緣對齊、不被拉高（E2b 第四輪 #3）。
      await expect(
        form.locator('.follow-up-status > .field-error')
      ).toHaveCount(1);
      const layout = await form.evaluate((element) => {
        const box = (selector: string) => {
          const rect = element.querySelector(selector)!.getBoundingClientRect();
          return {
            left: rect.left,
            top: rect.top,
            bottom: rect.bottom,
            height: rect.height
          };
        };
        return {
          select: box('select[name="status"]'),
          input: box('input[name="medicalRecordNumber"]'),
          error: box('.follow-up-status .field-error')
        };
      });
      expect(
        Math.abs(layout.error.left - layout.select.left)
      ).toBeLessThanOrEqual(1);
      expect(layout.error.top - layout.select.bottom).toBeGreaterThan(6);
      expect(layout.select.height).toBeLessThan(64);
      if (width >= 1024)
        expect(
          Math.abs(layout.select.top - layout.input.top)
        ).toBeLessThanOrEqual(1);
      expect(await decisions()).toBe(before);
      await status.selectOption('required');
      await expect(status).not.toHaveAttribute('aria-invalid');
      await expect(status).not.toHaveAttribute('aria-describedby');
      await expect(form.locator('.follow-up-status .field-error')).toHaveCount(
        0
      );
    });
  }

  for (const width of [390, 600]) {
    test(`篩選列的下拉放得下目前選項的文字（${width}px）`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await login(page);
      await page.goto('/staff#appointments-section');
      await page.locator('#appointment-status-filter').selectOption('today');
      await page.locator('#appointment-kind-filter').selectOption('all');
      // E2b 第五輪 N-1：auto-fit 曾在 600–768 排成四、五欄，下拉只剩 1/4 寬、
      // 選項文字被裁掉。兩個下拉並排在同一列，各自放得下目前選項的文字＋箭頭。
      const selects = await page
        .locator('#appointment-filters select')
        .evaluateAll((elements) =>
          elements.map((element) => {
            const select = element as HTMLSelectElement;
            const style = getComputedStyle(select);
            const probe = document.createElement('span');
            probe.style.fontFamily = style.fontFamily;
            probe.style.fontSize = style.fontSize;
            probe.style.fontWeight = style.fontWeight;
            probe.style.letterSpacing = style.letterSpacing;
            probe.style.whiteSpace = 'pre';
            probe.textContent = select.selectedOptions[0]?.textContent ?? '';
            document.body.append(probe);
            const text = probe.getBoundingClientRect().width;
            probe.remove();
            return {
              id: select.id,
              top: select.getBoundingClientRect().top,
              text,
              room:
                select.clientWidth -
                parseFloat(style.paddingLeft) -
                parseFloat(style.paddingRight)
            };
          })
        );
      // 狀態、掛號別、排序三個下拉（外加搜尋框與方向鈕在同一區）。
      expect(selects).toHaveLength(3);
      // 箭頭約 16px。
      for (const select of selects)
        expect(select.room, select.id).toBeGreaterThanOrEqual(select.text + 16);
    });
  }

  test('1280 寬清單：日期、時間與姓名不被拆行（ART-D3、E2b 第四輪 #4）', async ({
    page
  }) => {
    // 固定在第一個可選時段就是 12/31 的時刻：createBooking 那一列的日期也是
    // 「12月31日」，用文字找列會同時找到兩列，所以下面用代碼找。
    await page.clock.setFixedTime(new Date('2026-12-30T20:00:00+08:00'));
    await page.setViewportSize({ width: 1280, height: 800 });
    await login(page);
    await createBooking(page);
    // 最長的完整日期（兩位數月、日）是最容易把清單撐寬的一列（比照 ui-redesign）。
    await page.evaluate((key) => {
      const state = JSON.parse(window.localStorage.getItem(key) ?? 'null');
      const source = state.appointments.at(-1);
      state.appointments.push(
        {
          ...source,
          id: 'appointment_long_date',
          startsAt: '2026-12-31T04:00:00.000Z'
        },
        // 隔年的前面多了年份，是清單裡最長的寫法。
        {
          ...source,
          id: 'appointment_next_year',
          startsAt: '2027-12-31T04:00:00.000Z'
        }
      );
      window.localStorage.setItem(key, JSON.stringify(state));
    }, STORAGE_KEY);
    await page.reload();
    await showAllAppointments(page);
    // 日期時間、姓名、狀態各只有一個行框。
    for (const [id, date] of [
      ['appointment_long_date', '12月31日（四）12:00'],
      ['appointment_next_year', '2027年12月31日（五）12:00']
    ] as const) {
      const row = page.locator(`[data-appointment-card="${id}"]`);
      const pieces = await row.evaluate((element) =>
        [
          ...element.querySelectorAll(
            '.appt-when, .appt-name-text, .appt-status'
          )
        ].map((piece) => ({
          text: piece.textContent ?? '',
          lines: Math.round(
            piece.getBoundingClientRect().height /
              parseFloat(getComputedStyle(piece).fontSize) /
              1.4
          )
        }))
      );
      expect(pieces.length).toBe(3);
      expect(pieces[0]!.text).toBe(date);
      for (const piece of pieces)
        expect(piece.lines, piece.text).toBeLessThanOrEqual(1);
    }
    // 不撐出清單外，也不撐出整頁橫捲（E2b 第六輪：曾凸出 31px）。
    expect(
      await page
        .locator('#appointments')
        .evaluate(
          (element) =>
            element.querySelector('ul')!.getBoundingClientRect().right -
            element.getBoundingClientRect().right
        )
    ).toBeLessThanOrEqual(1);
    expect(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth
      )
    ).toBeLessThanOrEqual(1);
    // 平板寬度一列本來就排兩行：隔年的日期可以和時間分開，日期自己不從中間斷開。
    for (const width of [800, 1024]) {
      await page.setViewportSize({ width, height: 800 });
      const lines = await page
        .locator('[data-appointment-card="appointment_next_year"] .appt-when')
        .evaluate((element) => {
          const text = element.textContent;
          const walker = document.createTreeWalker(element, 4);
          const tops = new Set<number>();
          let index = 0;
          while (walker.nextNode()) {
            const node = walker.currentNode as Text;
            for (let at = 0; at < node.data.length; at += 1, index += 1) {
              if (index >= text.length - 5) continue;
              const range = document.createRange();
              range.setStart(node, at);
              range.setEnd(node, at + 1);
              tops.add(Math.round(range.getBoundingClientRect().top));
            }
          }
          return tops.size;
        });
      expect(lines, `${width}`).toBe(1);
    }
  });

  for (const width of [320, 390, 600]) {
    test(`手機週檢視帶掛號別圖示、日期寫法一致；勾選項目 44px（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await login(page);
      await createBooking(page);
      // 錨定到被渲染的那一週（理由見 seedAppointmentCopies 的註解）。
      await seedAppointmentCopies(page, 1);
      await page.goto('/staff#appointments-section');
      await showAllAppointments(page);
      await showPanel(page, 'week-section');
      // 手機清單：每一列寫出掛號別，日期是「12月2日（三）」，不再是「02」「週三」。
      const kind = page.locator('.wk-row .wk-kind').first();
      await expect(kind).toBeVisible();
      await expect(kind).toHaveText(/^(初診|回診)$/);
      await expect(page.locator('.wk-daysec h3').first()).toHaveText(
        /^\d{1,2}月\d{1,2}日（.）/
      );
      // 姓名整句換行、不截成「…」；列和外框右緣留內距。
      const name = page.locator('.wk-who strong').first();
      await expect(name).not.toHaveCSS('text-overflow', 'ellipsis');
      expect(
        await name.evaluate(
          (element) => element.scrollWidth - element.clientWidth
        )
      ).toBeLessThanOrEqual(0);
      const inset = await page
        .locator('.wk-row')
        .first()
        .evaluate(
          (element) =>
            element.closest('.week-view')!.getBoundingClientRect().right -
            element.getBoundingClientRect().right
        );
      expect(inset).toBeGreaterThanOrEqual(0);
      // #10：勾選項目的可點區域至少 44px。
      for (const [panel, selector] of [
        ['appointments-section', '.find-meta label'],
        ['booking-section', '#booking-items .tag-option']
      ]) {
        await showPanel(page, panel);
        const target = page.locator(selector).first();
        const box = await target.boundingBox();
        expect(box!.height, selector).toBeGreaterThanOrEqual(44);
      }
    });
  }

  for (const width of [320, 390, 600]) {
    test(`文字 200%：卡片動作鍵換列、字與圖示不溢出按鈕、不撐出橫捲（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await login(page);
      await createBooking(page);
      await showAllAppointments(page);
      await doubleText(page);
      const card = page.locator('[data-appointment-card]').first();
      await openCard(card);
      // 字與圖示都留在自己的按鈕裡，不溢出。
      const spill = await card.evaluate((element) =>
        [...element.querySelectorAll('button.appt-open, .appt-card-btn')].map(
          (control) => {
            const box = control.getBoundingClientRect();
            return Math.max(
              0,
              ...[...control.querySelectorAll('*')].map((child) => {
                const inner = child.getBoundingClientRect();
                return Math.max(box.left - inner.left, inner.right - box.right);
              }),
              control.scrollWidth - control.clientWidth
            );
          }
        )
      );
      expect(spill.length).toBeGreaterThanOrEqual(3);
      for (const value of spill) expect(value).toBeLessThanOrEqual(1);
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth
        )
      ).toBeLessThanOrEqual(1);
    });

    test(`黏在頂端的結果訊息不蓋住聚焦的回診欄位（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 700 });
      await login(page);
      await createBooking(page);
      await showAllAppointments(page);
      await finishVisit(page);
      const status = page.locator('#status');
      await expect(status).toHaveAttribute('data-state', 'success');
      const form = page
        .locator('#follow-up-list [data-follow-up-form]')
        .first();
      // E2b 第三輪 #2：個管師、自填備註先捲到訊息底下，再聚焦，欄位要露出來，
      // 連聚焦框（外擴 6px）也不被蓋住。WebKit 的 focus() 不理會 scroll-padding，
      // 靠工作臺自己的 focusin 讓開（第五輪 B2），所以兩個引擎都要過。
      for (const field of [
        form.locator('select[name="managerId"]'),
        form.locator('input[name="noteText"]')
      ]) {
        if ((await field.count()) === 0) continue;
        await field.evaluate((element) => {
          window.scrollTo({
            top: element.getBoundingClientRect().top + window.scrollY - 8,
            behavior: 'instant'
          });
        });
        await field.focus();
        await expect
          .poll(async () => {
            const covered = await field.evaluate((element) => {
              const banner = document
                .getElementById('status')!
                .getBoundingClientRect();
              return banner.bottom - element.getBoundingClientRect().top;
            });
            return covered;
          })
          .toBeLessThanOrEqual(-6);
      }
    });
  }

  test('320 寬、文字 200%：卡片與刪除確認框都不撐出橫捲、按鈕不拆字（#1、#2）', async ({
    page
  }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await login(page);
    await createBooking(page);
    await showAllAppointments(page);
    await doubleText(page);
    const overflow = () =>
      page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth
      );
    // 品牌名維持一行。
    const brand = await page.locator('.brand strong').boundingBox();
    expect(brand!.width).toBeGreaterThan(brand!.height);
    // 副標「預約營運工作臺」最後一行不只一個字（ART-T7）。
    const orphan = await page.locator('.brand small').evaluate((element) => {
      const text = element.lastChild as Text;
      const range = document.createRange();
      const lineTop = (offset: number) => {
        range.setStart(text, offset);
        range.setEnd(text, offset + 1);
        return range.getBoundingClientRect().top;
      };
      return Math.abs(lineTop(text.length - 1) - lineTop(text.length - 2)) > 1;
    });
    expect(orphan).toBe(false);
    // 卡片處置列與展開的選單都不撐出橫捲（先前 417，第二輪 332／354）。
    expect(await overflow()).toBeLessThanOrEqual(1);
    // WebKit 不會自己裁掉放不下的下拉文字，篩選列的「全部掛號別」曾撐出 34px
    // （E2b 第四輪 #1）。最長的選項「當日初診／回診」也一樣不得撐出橫捲。
    for (const value of ['today', 'all']) {
      await page.locator('#appointment-status-filter').selectOption(value);
      expect(await overflow(), value).toBeLessThanOrEqual(1);
    }
    const card = page.locator('[data-appointment-card]').first();
    await openCard(card);
    expect(await overflow()).toBeLessThanOrEqual(1);
    await openCardMore(card);
    expect(await overflow()).toBeLessThanOrEqual(1);
    const del = card.locator('[data-appointment-action="delete"]');
    await del.evaluate((el: HTMLElement) =>
      el.scrollIntoView({ block: 'center', behavior: 'instant' })
    );
    await del.click();
    const dialog = page.locator('dialog.confirm-dialog');
    const frame = await dialog.boundingBox();
    for (const button of await dialog
      .locator('.confirm-dialog-actions .button')
      .all()) {
      const box = await button.boundingBox();
      expect(box!.x + box!.width).toBeLessThanOrEqual(
        frame!.x + frame!.width + 1
      );
      expect(box!.width).toBeGreaterThan(box!.height);
    }
  });
});

// M：程式捲動一律經過 modules/scroll-motion.js（workbench-2/15/16/17、WS-5、N6、
// 4-4）。本檔 beforeEach 已開減少動態；最後一步才切回一般模式量全域 scroll-behavior。
test.describe('M 捲動與動效', () => {
  for (const width of [320, 390, 600, 1280]) {
    test(`減少動態時程式捲動瞬間到位、不上浮，捲到的目標不被 #status 蓋住（${width}px）`, async ({
      page
    }) => {
      // 固定在週六早上（10:00 開診，state-schema.js）：seed 從當天 10:00 起排，新建
      // 的那筆落在清單前段、下方還有十幾列，捲動才真的能把它帶到頂端。不固定的話，
      // 下午跑時它會排在清單最後、停在頁尾，量不出有沒有被蓋住。
      await page.clock.setFixedTime(new Date('2030-10-19T08:00:00+08:00'));
      await page.setViewportSize({ width, height: 700 });
      await login(page);
      await createBooking(page);
      const ids = await seedAppointmentCopies(page, 19);
      const targetId = ids.at(-1)!;
      // 重新載入後工作臺開機是非同步的：先等週檢視畫出事件。開機時依網址 hash
      // 捲到分頁頂端的那一次排在同一個 task 的 rAF 裡（workspace-tabs.js）；再等一個
      // rAF 讓它先跑完，否則它會在之後的操作途中把頁面捲回分頁頂端（WebKit 實測）。
      await showPanel(page, 'week-section');
      await expect(
        page.locator(`#week-view [data-week-event="${targetId}"]`)
      ).toHaveCount(1);
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(resolve))
      );
      // 切到全部狀態，建立後清單才有那張卡片可捲；再換回總覽，createBooking 的
      // goto 才是同頁的 hash 導覽，篩選不會被重設。
      await showPanel(page, 'appointments-section');
      await showAllAppointments(page);
      await page.evaluate(() => {
        window.location.hash = 'overview';
      });
      await createBooking(page, { name: '測試患者乙', phone: '0922333444' });

      // 建立後捲到新卡片（block start），上緣不得落在黏住的結果訊息底下。桌機
      // 沒有 scroll-padding-top、列也沒有 scroll-margin，而 #status 一直是 sticky：
      // main 在 1280 會把卡片捲到 y=0、壓在訊息底下。手機寬度是守門（有
      // scroll-padding-top，main 也會過）。
      const placement = (selector: string) =>
        page.locator(selector).evaluate((element) => {
          const status = document.querySelector('#status')!;
          return {
            sticky: getComputedStyle(status).position === 'sticky',
            statusBottom: status.getBoundingClientRect().bottom,
            top: element.getBoundingClientRect().top,
            viewport: window.innerHeight
          };
        });
      const createdCard = '[data-appointment-card]:has-text("測試患者乙")';
      // 失敗時的 diff 會帶出實際的 top／statusBottom，看得出是被蓋住還是沒捲到。
      await expect
        .poll(async () => {
          const box = await placement(createdCard);
          return {
            ...box,
            // 結果寫在建立預約頁，#status 可能是空的（空的不黏在頂端，也就蓋不到）。
            covered: box.sticky && box.top < box.statusBottom,
            inView: box.top >= 0 && box.top < box.viewport
          };
        })
        .toMatchObject({ covered: false, inView: true });

      // 點週檢視事件 → 在原地展開那一筆，不跳到別頁；展開的卡片不被黏住的訊息蓋住。
      await showPanel(page, 'week-section');
      await page.locator(`#week-view [data-week-event="${targetId}"]`).click();
      const host = `#week-view [data-appointment-card="${targetId}"]`;
      await expect(page.locator(`${host} .appt-detail`)).toBeVisible();
      await expect(page.locator('#week-section')).toBeVisible();
      await expect
        .poll(async () => {
          const row = await placement(host);
          return {
            ...row,
            covered: row.top < row.statusBottom,
            inView: row.top < row.viewport
          };
        })
        .toMatchObject({ covered: false, inView: true });
      await page.keyboard.press('Escape');
      await expect(page.locator(`${host} .appt-detail`)).toHaveCount(0);
      await expect(
        page.locator(`#week-view [data-week-event="${targetId}"]`)
      ).toBeFocused();

      // 滑鼠停在按鈕與週事件上不上浮（workbench-16、booking-20）。
      // 週事件取最後一個：桌機日期欄裡相鄰時段的事件會並排重疊，最後畫的在最上層。
      await showPanel(page, 'week-section');
      for (const selector of ['#week-view [data-week-event]', '#week-today']) {
        // 「回到本週」只在不是本週時出現：量它之前先翻到下一週。
        if (selector === '#week-today')
          await page.locator('#week-next').click();
        const target = page.locator(selector).last();
        await target.hover();
        expect(
          await target.evaluate(
            (element) => getComputedStyle(element).transform
          ),
          selector
        ).toBe('none');
      }

      // 列提示的靜態底色不被表格 hover 底色蓋掉（workbench-17）。用沒有計時器
      // 的另一列，免得 --motion-attention 到期把 class 拿掉。
      await showPanel(page, 'appointments-section');
      const flashed = page
        .locator(
          `[data-appointment-card]:not([data-appointment-card="${targetId}"])`
        )
        .first();
      // 前面按「看這一筆」時工作臺自己也亮了那一列，1.6 秒後會把清單上所有列的提示
      // 一起收掉；等它收完再加，否則這裡加的會被同一次收掉。
      await expect(page.locator('.appt-row.is-flash')).toHaveCount(0);
      await flashed.evaluate((element) => element.classList.add('is-flash'));
      await flashed.locator('.appt-line').hover();
      await expect
        .poll(() =>
          flashed.evaluate((element) => {
            const probe = document.createElement('div');
            probe.style.backgroundColor = 'var(--tint-honey-2)';
            document.body.append(probe);
            const expected = getComputedStyle(probe).backgroundColor;
            probe.remove();
            return getComputedStyle(element).backgroundColor === expected;
          })
        )
        .toBe(true);

      // 全域不再平滑捲動（workbench-15、booking-19）：Tab 聚焦、Alt+N 與瀏覽器原生的
      // fragment 捲動都瞬間到位；換分頁仍由 helper 依減少動態設定決定要不要平滑。
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      expect(
        await page.evaluate(
          () => getComputedStyle(document.documentElement).scrollBehavior
        )
      ).toBe('auto');
    });
  }
});

// W2：工作臺的鍵盤操作與版面（workbench-3/6/7/10/11/12/18、WS-2/3、N1/5/8、
// workbench-A7/A9/A10/A14/A15、PHONE-GATE 長姓名）。合成資料、寬度 320～1280。
const W2_WIDTHS = [320, 390, 600, 1024, 1280] as const;
const LONG_NAME = `歐陽${'測試長名字範例'.repeat(4)}`;

/** 加兩列最難排的資料：30 字中文姓名配兩位數月日、30 字拉丁姓名。 */
async function seedLongRows(page: Page): Promise<void> {
  await page.evaluate(
    ({ key, longName, lastDay }) => {
      const state = JSON.parse(window.localStorage.getItem(key) ?? 'null');
      const source = state.appointments.at(-1);
      const patient = state.patients.find(
        (item: { id: string }) => item.id === source.patientId
      );
      state.patients.push(
        { ...patient, id: 'patient_w2_long', name: longName },
        {
          ...patient,
          id: 'patient_w2_latin',
          name: 'MUHAMMAD ABDULLAH BIN HASSAN A'
        }
      );
      state.appointments.push(
        {
          ...source,
          id: 'appointment_w2_long',
          patientId: 'patient_w2_long',
          startsAt: `${lastDay}T04:00:00.000Z`,
          itemLabel: '鼻中膈彎曲、下鼻甲 RF'
        },
        {
          ...source,
          id: 'appointment_w2_latin',
          patientId: 'patient_w2_latin',
          startsAt: `${lastDay}T04:30:00.000Z`
        }
      );
      window.localStorage.setItem(key, JSON.stringify(state));
    },
    {
      key: STORAGE_KEY,
      longName: LONG_NAME,
      lastDay: `${taipeiDay().slice(0, 4)}-12-31`
    }
  );
  await page.reload();
  await expect(page.locator('#login-view')).toBeHidden();
  await showAllAppointments(page);
}

const pageOverflow = (page: Page) =>
  page.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth
  );

/** 等兩個 frame：聚焦後讓開黏住訊息的那一步在下一個 frame。 */
const twoFrames = (page: Page) =>
  page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve))
      )
  );

/** 一列裡最後一個可聚焦的處置（「更多處置」的 summary 或最後一顆按鈕）。 */
const lastControl = (card: Locator) =>
  card.locator('button.appt-open, .appt-act').last();

test.describe('W2 工作臺鍵盤操作與版面', () => {
  for (const width of W2_WIDTHS) {
    test(`清單：長姓名不撐出橫捲、不被截斷，打開鈕看得到（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await login(page);
      await createBooking(page);
      await seedLongRows(page);
      await expect(
        page.locator('[data-appointment-card="appointment_w2_long"]')
      ).toContainText(LONG_NAME);
      // PHONE-GATE：30 字姓名在 320／390 曾撐出 185／115px 的整頁橫捲。姓名換行，
      // 不截斷，完整名稱就在畫面上。
      expect(await pageOverflow(page)).toBeLessThanOrEqual(1);
      const layout = await page.locator('#appointments').evaluate((list) => {
        const listBox = list.getBoundingClientRect();
        return [...list.querySelectorAll('li[data-appointment-card]')].map(
          (row) => {
            const name = row.querySelector('.appt-name-text')!;
            const open = row
              .querySelector('.appt-open')!
              .getBoundingClientRect();
            return {
              id: row.getAttribute('data-appointment-card'),
              nameClipped: name.scrollWidth - name.clientWidth,
              rowOverflow: row.scrollWidth - row.clientWidth,
              openInView:
                open.left >= listBox.left - 1 &&
                open.right <= Math.min(listBox.right, innerWidth) + 1
            };
          }
        );
      });
      expect(layout.length).toBeGreaterThanOrEqual(3);
      for (const row of layout) {
        expect(row.nameClipped, row.id!).toBeLessThanOrEqual(1);
        expect(row.rowOverflow, row.id!).toBeLessThanOrEqual(1);
        expect(row.openInView, row.id!).toBe(true);
      }
      // 分區標題只在詞界換行，不留單獨一個字（1024 寬曾是「預約與回診管／理」）。
      const headingLines = await page
        .locator('#appointments-heading')
        .evaluate((heading) => {
          const tops: number[] = [];
          const lines: string[] = [];
          const walker = document.createTreeWalker(
            heading,
            NodeFilter.SHOW_TEXT
          );
          const range = document.createRange();
          while (walker.nextNode()) {
            const node = walker.currentNode as Text;
            for (let index = 0; index < node.data.length; index += 1) {
              range.setStart(node, index);
              range.setEnd(node, index + 1);
              const { top } = range.getBoundingClientRect();
              let line = tops.findIndex((seen) => Math.abs(seen - top) < 4);
              if (line < 0) {
                tops.push(top);
                lines.push('');
                line = tops.length - 1;
              }
              lines[line] += node.data[index];
            }
          }
          return lines;
        });
      for (const line of headingLines)
        expect(line.trim().length, headingLines.join('／')).toBeGreaterThan(1);
      // 打開長姓名那一列的卡片：完整、不被下一列蓋住、不撐出橫捲。
      const card = page.locator(
        '[data-appointment-card="appointment_w2_long"]'
      );
      await openCard(card);
      const detail = await card.locator('.appt-detail').boundingBox();
      expect(detail!.x).toBeGreaterThanOrEqual(-1);
      expect(detail!.x + detail!.width).toBeLessThanOrEqual(width + 1);
      expect(await pageOverflow(page)).toBeLessThanOrEqual(1);
    });

    test(`鍵盤處置後焦點留在同一列；完成看診後焦點進回診表單（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await login(page);
      await createBooking(page);
      await showAllAppointments(page);
      const card = page.locator('[data-appointment-card]').first();
      const id = await card.getAttribute('data-appointment-card');
      await travelPastAppointmentStart(page, card);
      await openCard(card);
      // workbench-3、N1：Enter 到診 → 確認框 → Tab 到「確認到診」→ Enter。
      await card.locator('[data-appointment-action="arrive"]').focus();
      await page.keyboard.press('Enter');
      const dialog = page.locator('dialog.confirm-dialog');
      await expect(dialog).toBeVisible();
      await page.keyboard.press('Tab');
      await page.keyboard.press('Enter');
      await expect(page.locator('#status')).toContainText('已記錄到診');
      // 整列重畫過，焦點落在同一筆的新主要動作「完成看診」，不是 body。
      await expect(
        page.locator(
          `[data-appointment-card="${id}"] [data-appointment-action="complete"]`
        )
      ).toBeFocused();
      // N5：完成看診後頁面捲到「登錄回診指示」，焦點跟著進那張表單。
      await page.keyboard.press('Enter');
      await expect(dialog).toBeVisible();
      await page.keyboard.press('Tab');
      await page.keyboard.press('Enter');
      await expect(page.locator('#status')).toContainText('看診已完成');
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              document.activeElement
                ?.closest('[data-follow-up-form]')
                ?.getAttribute('data-follow-up-form') ?? null
          )
        )
        .toBe(id);
      await travelBackToNow(page);
    });

    test(`週檢視事件、選時段與漏填欄位都把焦點留在對的地方（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await login(page);
      await createBooking(page);
      // 錨定到被渲染的那一週（理由見 seedAppointmentCopies 的註解）。
      const [targetId] = await seedAppointmentCopies(page, 1);
      await showPanel(page, 'week-section');
      const event = page.locator(`#week-view [data-week-event="${targetId}"]`);
      await expect(event).toHaveCount(1);
      // 開機時依 hash 捲到分頁頂端的那一次在 rAF 裡，先讓它跑完（見 M 的測試）。
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(resolve))
      );
      // workbench-6：Enter 之後焦點在那一列，不留在已捲出畫面的事件上。
      await event.focus();
      await page.keyboard.press('Enter');
      await expect(
        page.locator(`[data-appointment-card="${targetId}"] .wk-close`)
      ).toBeFocused();

      // WS-3：鍵盤選時段後焦點留在同一顆時段鍵。
      await showPanel(page, 'booking-section');
      // 要兩個以上時段的日子：傍晚時當天可能只剩一個。
      await page
        .locator('#slots [data-slot-day]:not(.is-empty)')
        .and(page.locator(':not([aria-label$="，1 個時段"])'))
        .first()
        .click();
      const slot = page
        .locator('#slots [data-select-slot]:not([disabled])')
        .nth(1);
      const slotId = await slot.getAttribute('data-select-slot');
      await slot.focus();
      await page.keyboard.press('Enter');
      await expect(
        page.locator(`#slots [data-select-slot="${slotId}"]`)
      ).toBeFocused();

      // workbench-10：漏填時每欄寫出中文說明、標 aria-invalid，焦點到第一欄，公告處數。
      // 時段已選，所以是五個欄位加「看什麼」「告知方式」兩組；生日的月、日算同一處。
      await page.locator('#booking-form button[type="submit"]').focus();
      await page.keyboard.press('Enter');
      const name = page.locator('#booking-name');
      await expect(name).toBeFocused();
      await expect(
        page.locator('#booking-form [aria-invalid="true"]')
      ).toHaveCount(6);
      await expect(page.locator('#booking-items')).toHaveAttribute(
        'aria-describedby',
        'booking-items-error'
      );
      await expect(name).toHaveAccessibleDescription('請填寫姓名。');
      await expect(name).toHaveAccessibleName('姓名');
      await expect(
        page.locator('#booking-nationality')
      ).toHaveAccessibleDescription('請選擇國籍。');
      await expect(page.locator('#status')).toHaveText(
        '還缺姓名、電話、生日、國籍、看什麼、告知方式'
      );
      await expect(page.locator('#booking-name-error')).toBeVisible();
      expect(await pageOverflow(page)).toBeLessThanOrEqual(1);
      // 補上之後說明與 aria-invalid 一起拿掉。
      await name.fill('測試患者丙');
      await expect(name).not.toHaveAttribute('aria-invalid');
      await expect(page.locator('#booking-name-error')).toHaveCount(0);
      await expect(
        page.locator('#booking-form [aria-invalid="true"]')
      ).toHaveCount(5);
    });

    test(`Shift+Tab 往上時聚焦的控制項不被黏住的結果訊息蓋住（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 700 });
      await login(page);
      await createBooking(page);
      await seedAppointmentCopies(page, 8);
      await showAllAppointments(page);
      await lastControl(page.locator('[data-appointment-card]').last()).focus();
      // workbench-7：從清單底部往上走，每一步聚焦的控制項都在 #status 下方。
      for (let step = 0; step < 16; step += 1) {
        await page.keyboard.press('Shift+Tab');
        await twoFrames(page);
        const geometry = await page.evaluate(() => {
          const focused = document.activeElement!;
          const status = document.querySelector('#status')!;
          return {
            inList: focused.closest('#appointments') !== null,
            sticky:
              getComputedStyle(status).position === 'sticky' &&
              (status.textContent ?? '').trim() !== '',
            top: focused.getBoundingClientRect().top,
            statusBottom: status.getBoundingClientRect().bottom
          };
        });
        if (geometry.inList && geometry.sticky)
          expect(geometry.top, `step ${step}`).toBeGreaterThanOrEqual(
            geometry.statusBottom - 1
          );
      }
    });

    test(`批次部分失敗：沒處理的那筆保持勾選、焦點不掉到 body（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await login(page);
      await createBooking(page);
      await createBooking(page, { name: '測試患者乙', phone: '0922333444' });
      await showAllAppointments(page);
      const ids = await page
        .locator('[data-appointment-card]')
        .evaluateAll((rows) =>
          rows.map((row) => row.getAttribute('data-appointment-card')!)
        );
      for (const id of ids)
        await page.locator(`[data-appointment-select="${id}"]`).check();
      // 另一台先取消了第二筆（store 每次都重讀 localStorage）。
      await page.evaluate(
        ({ key, target }) => {
          const state = JSON.parse(window.localStorage.getItem(key)!);
          state.appointments.find(
            (item: { id: string }) => item.id === target
          ).status = 'cancelled';
          window.localStorage.setItem(key, JSON.stringify(state));
        },
        { key: STORAGE_KEY, target: ids[1] }
      );
      // 取消要先選是誰要改的：第一次按亮出單選，選了再按一次。
      await page.locator('#appointment-batch-cancel').click();
      await chooseWho(page.locator('#appointment-batch-who'));
      await page.locator('#appointment-batch-cancel').click();
      await page.locator('.confirm-dialog button.button-danger').click();
      // N8：不以「0 筆」開頭、寫出還留著勾選；沒處理的那筆真的還勾著。
      await expect(page.locator('#status')).toContainText(
        '1 筆已取消並釋放時段；1 筆未處理，仍保持勾選'
      );
      await expect(
        page.locator(`[data-appointment-select="${ids[1]}"]`)
      ).toBeChecked();
      await expect(
        page.locator(`[data-appointment-select="${ids[0]}"]`)
      ).not.toBeChecked();
      expect(
        await page.evaluate(() => document.activeElement === document.body)
      ).toBe(false);
    });

    test(`週檢視：已處理的淡化留在原位，那天不說「尚無預約」（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await login(page);
      await createBooking(page);
      const [doneId] = await seedAppointmentCopies(page, 1);
      await page.evaluate(
        ({ key, target }) => {
          const state = JSON.parse(window.localStorage.getItem(key)!);
          state.appointments.find(
            (item: { id: string }) => item.id === target
          ).status = 'completed';
          window.localStorage.setItem(key, JSON.stringify(state));
        },
        { key: STORAGE_KEY, target: doneId }
      );
      await page.reload();
      await expect(page.locator('#login-view')).toBeHidden();
      await showPanel(page, 'week-section');
      const event = page.locator(`#week-view [data-week-event="${doneId}"]`);
      await expect(event).toHaveClass(/is-ended/);
      // 那一天有預約（已處理的），不寫「沒有預約」。寬於 1024 畫時間軸，沒有清單的那一行字。
      const day =
        width <= 1024
          ? page.locator('.wk-daysec').filter({
              has: page.locator(`[data-week-event="${doneId}"]`)
            })
          : page.locator('#week-view');
      await expect(day).not.toContainText('沒有預約');
      await expect(event).toHaveAttribute('aria-label', /已完成/);
    });
  }

  for (const width of [320, 390, 600] as const) {
    test(`手機卡片：勾選區 44px、批次列固定在底部導覽上方、展開的卡片不被導覽蓋住（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await login(page);
      await createBooking(page);
      await seedAppointmentCopies(page, 6);
      await showAllAppointments(page);
      const card = page.locator('[data-appointment-card]').first();
      // workbench-A15：勾選框可點區 44px。
      const hit = await card.locator('.row-select-hit').boundingBox();
      expect(hit!.width).toBeGreaterThanOrEqual(44);
      expect(hit!.height).toBeGreaterThanOrEqual(44);
      // workbench-A9：勾選後批次列固定在底部導覽上方，往下捲也在。
      const box = card.locator('[data-appointment-select]');
      const bar = page.locator('#appointment-batch-bar');
      const nav = page.locator('#workspace-navigation');
      await box.check();
      await expect(bar).toBeVisible();
      await page.evaluate(() => window.scrollBy(0, 1200));
      await twoFrames(page);
      const barBox = await bar.boundingBox();
      const navBox = await nav.boundingBox();
      expect(barBox!.y + barBox!.height).toBeLessThanOrEqual(navBox!.y + 1);
      expect(barBox!.y).toBeGreaterThan(0);
      // 批次按鈕和單筆同一條路徑：可按、可點區 44px。
      const batchCancel = bar.locator('#appointment-batch-cancel');
      await expect(batchCancel).toBeVisible();
      expect((await batchCancel.boundingBox())!.height).toBeGreaterThanOrEqual(
        44
      );
      await page.evaluate(() => window.scrollTo(0, 0));
      await box.uncheck();
      await expect(bar).toBeHidden();
      // workbench-A10：展開的卡片接在自己那一列下緣，和下一列隔開，最後一顆動作鍵
      // 捲進來後不被底部導覽蓋住。
      await openCard(card);
      const [rowBox, nextBox] = await Promise.all([
        card.boundingBox(),
        page.locator('[data-appointment-card]').nth(1).boundingBox()
      ]);
      expect(nextBox!.y).toBeGreaterThanOrEqual(rowBox!.y + rowBox!.height - 1);
      const last = card
        .locator('[data-card-actions] .appt-card-btn:visible')
        .last();
      await last.scrollIntoViewIfNeeded();
      const lastBox = await last.boundingBox();
      const navNow = await nav.boundingBox();
      expect(lastBox!.y + lastBox!.height).toBeLessThanOrEqual(navNow!.y + 1);
      expect(await pageOverflow(page)).toBeLessThanOrEqual(1);
    });

    test(`手機通知面板左右各 16px，關閉鈕 44px（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await login(page);
      await page.locator('#nav-bell').click();
      const popover = page.locator('#notification-popover');
      await expect(popover).toBeVisible();
      const box = await popover.boundingBox();
      expect(Math.round(box!.x)).toBe(16);
      expect(Math.round(width - box!.x - box!.width)).toBe(16);
      const close = await page.locator('#notification-close').boundingBox();
      expect(close!.width).toBeGreaterThanOrEqual(44);
      expect(close!.height).toBeGreaterThanOrEqual(44);
    });
  }

  test('320 寬篩選列的下拉放得下「當日初診／回診」', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 800 });
    await login(page);
    await page.goto('/staff#appointments-section');
    await page.locator('#appointment-status-filter').selectOption('today');
    await page.locator('#appointment-kind-filter').selectOption('all');
    const rooms = await page
      .locator('#appointment-filters select')
      .evaluateAll((elements) =>
        elements.map((element) => {
          const select = element as HTMLSelectElement;
          const style = getComputedStyle(select);
          const probe = document.createElement('span');
          probe.style.fontFamily = style.fontFamily;
          probe.style.fontSize = style.fontSize;
          probe.style.fontWeight = style.fontWeight;
          probe.style.letterSpacing = style.letterSpacing;
          probe.style.whiteSpace = 'pre';
          probe.textContent = select.selectedOptions[0]?.textContent ?? '';
          document.body.append(probe);
          const text = probe.getBoundingClientRect().width;
          probe.remove();
          return {
            id: select.id,
            spare:
              select.clientWidth -
              parseFloat(style.paddingLeft) -
              parseFloat(style.paddingRight) -
              text
          };
        })
      );
    // 箭頭約 16px；先前「當日初診／回診」連文字都差 1px。
    for (const room of rooms)
      expect(room.spare, room.id).toBeGreaterThanOrEqual(16);
    expect(await pageOverflow(page)).toBeLessThanOrEqual(1);
  });
});

// W2 第二輪：建立預約的欄位說明位置、清單只有一兩列時的選單、「今天」標記。
const hitTest = (element: Element) => {
  const box = element.getBoundingClientRect();
  const top = document.elementFromPoint(
    box.left + box.width / 2,
    box.top + box.height / 2
  );
  return top === element || element.contains(top);
};

test.describe('W2 第二輪', () => {
  for (const width of [390, 1280] as const) {
    test(`建立預約：每一處錯誤在自己欄位正下方，焦點到第一個錯處（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await login(page);
      await page.goto('/staff#appointments-section');
      await showPanel(page, 'booking-section');
      const submit = page.locator('#booking-form button[type="submit"]');
      const placement = () =>
        page.evaluate(() =>
          [...document.querySelectorAll('#booking-form .field-error')].map(
            (error) => {
              const owner = document.querySelector(
                `[aria-describedby="${error.id}"]`
              )!;
              const anchor = owner.matches('fieldset')
                ? owner.querySelector('legend')!
                : owner;
              const errorBox = error.getBoundingClientRect();
              const anchorBox = anchor.getBoundingClientRect();
              return {
                id: error.id,
                owner: owner.id,
                gap: errorBox.top - anchorBox.bottom,
                dx: Math.abs(errorBox.left - anchorBox.left)
              };
            }
          )
        );
      const expectUnder = (
        errors: Awaited<ReturnType<typeof placement>>,
        owners: string[]
      ) => {
        expect(errors.map((error) => error.owner)).toEqual(owners);
        for (const error of errors) {
          // 時段的欄名只給報讀（visually-hidden，1px 高），量起來會差 1px。
          expect(error.gap, error.id).toBeGreaterThanOrEqual(-1);
          expect(error.gap, error.id).toBeLessThanOrEqual(24);
          expect(error.dx, error.id).toBeLessThanOrEqual(2);
        }
      };

      // 全部漏填：依畫面順序列出，焦點到月曆目前可按的日期。
      await expect(page.locator('#slots [data-sc-month]')).toBeVisible();
      await submit.focus();
      await page.keyboard.press('Enter');
      await expect(
        page.locator('#slots [data-slot-day][tabindex="0"]')
      ).toBeFocused();
      await expect(page.locator('#status')).toHaveText(
        '還缺時間、姓名、電話、生日、國籍、看什麼、告知方式'
      );
      expectUnder(await placement(), [
        'booking-slot-group',
        'booking-name',
        'booking-phone',
        'booking-birth-month',
        'booking-birth-day',
        'booking-nationality',
        'booking-items',
        'booking-notice-channel'
      ]);
      await expect(
        page.locator('#booking-slot-group')
      ).toHaveAccessibleDescription('請選一個時段。');
      await chooseCalendarSlot(page.locator('#slots'));
      await expect(page.locator('#booking-slot-group-error')).toHaveCount(0);

      // 格式錯：電話「abc」、月份 13。補好的姓名說明立刻收掉。
      await page.locator('#booking-name').fill('測試患者丁');
      await expect(page.locator('#booking-name-error')).toHaveCount(0);
      await page.locator('#booking-phone').fill('abc');
      await page.locator('#booking-birth-month').fill('13');
      await page.locator('#booking-birth-day').fill('5');
      await page.locator('#booking-nationality [value="domestic"]').check();
      await submit.focus();
      await page.keyboard.press('Enter');
      const phone = page.locator('#booking-phone');
      await expect(phone).toBeFocused();
      await expect(phone).toHaveAttribute('aria-invalid', 'true');
      await expect(phone).toHaveAccessibleDescription(
        '請填 09 開頭的 10 碼手機。'
      );
      // 改選外國：換成外國的說明與國碼提示；改回本國就收掉提示。
      const phoneHint = page.locator('#booking-phone-hint');
      await page.locator('#booking-nationality [value="foreign"]').check();
      await expect(phone).toHaveAccessibleDescription(
        '電話只能填數字、+、-、空格和括號。'
      );
      await expect(phoneHint).toHaveText(
        '請填含國碼、聯絡得到的電話，例如 +1 202 555 0123。'
      );
      await page.locator('#booking-nationality [value="domestic"]').check();
      await expect(phoneHint).toBeEmpty();
      await expect(
        page.locator('#booking-birth-month')
      ).toHaveAccessibleDescription('月份請填 1–12 的數字。');
      expectUnder(await placement(), [
        'booking-phone',
        'booking-birth-month',
        'booking-items',
        'booking-notice-channel'
      ]);
      expect(await pageOverflow(page)).toBeLessThanOrEqual(1);

      await page.locator('#booking-notice-channel [value="phone"]').check();
      await phone.fill('0912345678');
      await page.locator('#booking-birth-month').fill('05');
      // P16：代約時選得到止鼾；超過 5 項先在畫面擋下，不等伺服器拒絕。
      const items = page.locator('#booking-items [data-booking-item]');
      await expect(items).toHaveCount(6);
      for (const item of await items.all()) await item.check();
      await submit.focus();
      await page.keyboard.press('Enter');
      await expect(page.locator('#booking-items-error')).toContainText(
        '最多選 5 項。'
      );
      for (const item of (await items.all()).slice(1)) await item.uncheck();
      await expect(page.locator('#booking-items-error')).toHaveCount(0);
      await expect(page.locator('#booking-form .field-error')).toHaveCount(0);
      await expect(
        page.locator('#booking-form [aria-invalid="true"]')
      ).toHaveCount(0);
      // workbench-9：時段在送出鍵之前，由上到下就是操作順序。
      expect(
        await page.evaluate(
          () =>
            document
              .querySelector('#slots')!
              .compareDocumentPosition(
                document.querySelector('#booking-form button[type="submit"]')!
              ) & Node.DOCUMENT_POSITION_FOLLOWING
        )
      ).toBeTruthy();
      await submit.click();
      await expect(page.locator('#booking-done')).toContainText(
        /約好了，.+測試患者丁/
      );
    });
  }

  // 1279 代表 1280 寬加上傳統捲軸：清單寬度不到 64rem，表格進入捲動容器。
  for (const width of [1024, 1279, 1280] as const) {
    test(`清單只有一兩列時，最後一列展開的卡片每個動作鍵都看得到、在最上層（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await login(page);
      await createBooking(page);
      await showAllAppointments(page);
      for (const count of [1, 2]) {
        if (count === 2) {
          await createBooking(page, {
            name: '測試患者乙',
            phone: '0922333444'
          });
          await showAllAppointments(page);
        }
        const rows = page.locator('[data-appointment-card]');
        await expect(rows).toHaveCount(count);
        await openCard(rows.last());
        const buttons = rows
          .last()
          .locator('[data-card-actions] .appt-card-btn:visible');
        await expect(buttons.first()).toBeVisible();
        for (const button of await buttons.all()) {
          await button.scrollIntoViewIfNeeded();
          expect(
            await button.evaluate(hitTest),
            `${count} 列：${await button.textContent()}`
          ).toBe(true);
        }
        await rows.last().locator('button.appt-open').click();
      }
    });
  }

  // 結果訊息黏在頂端：捲到那一列之後才出現的話，名字會被推到訊息底下。
  // 「版面還在動」：表單出現後，上面的內容又縮了幾格才到位（電腦忙的時候會這樣）。
  for (const [reducedMotion, settling] of [
    ['no-preference', false],
    ['reduce', false],
    ['reduce', true]
  ] as const) {
    test(`從今天頁按「登錄回診」，看得到是在替誰登錄（${reducedMotion}${settling ? '，版面還在動' : ''}）`, async ({
      page
    }) => {
      await page.emulateMedia({ reducedMotion });
      await page.clock.setFixedTime(new Date('2030-10-19T15:00:00+08:00'));
      await page.setViewportSize({ width: 1024, height: 768 });
      await login(page);
      await createBooking(page);
      await seedAppointmentCopies(page, 8);
      await page.evaluate((key) => {
        const state = JSON.parse(window.localStorage.getItem(key)!);
        for (const [index, item] of state.appointments.entries())
          Object.assign(item, {
            status: 'completed',
            startsAt: new Date(
              Date.parse('2030-10-19T10:00:00+08:00') + index * 900_000
            ).toISOString()
          });
        window.localStorage.setItem(key, JSON.stringify(state));
      }, STORAGE_KEY);
      await page.goto('/staff#overview');
      await page.reload();
      if (settling)
        await page.evaluate(() => {
          const list = document.querySelector<HTMLElement>('#follow-up-list')!;
          let extra = 60;
          const shrink = () => {
            if (list.querySelector('[data-follow-up-form]')) extra -= 10;
            list.style.paddingTop = `${extra}px`;
            if (extra > 0) requestAnimationFrame(shrink);
          };
          shrink();
        });
      await page.getByRole('button', { name: '登錄回診' }).nth(3).click();
      const row = page
        .locator('[data-followup-row]')
        .filter({ has: page.locator('[data-follow-up-form]') });
      await expect(row).toBeVisible();
      await expect(page.locator('#status')).toContainText('登錄回診指示');
      await waitForScrollIdle(page);
      await expect
        .poll(() =>
          row.evaluate(
            (element) =>
              element.getBoundingClientRect().top -
              document.querySelector('#status')!.getBoundingClientRect().bottom
          )
        )
        .toBeGreaterThanOrEqual(0);
    });
  }

  for (const width of [320, 390, 600] as const) {
    test(`行程表的「今天」標記不被當天的列高拉長（${width}px）`, async ({
      page
    }) => {
      // 固定在週六早上（10:00 開診）：當天就是週檢視裡的「今天」，seed 排在當天。
      await page.clock.setFixedTime(new Date('2030-10-19T08:00:00+08:00'));
      await page.setViewportSize({ width, height: 800 });
      await login(page);
      await createBooking(page);
      await seedAppointmentCopies(page, 4);
      await showPanel(page, 'week-section');
      const today = page.locator('.wk-daysec.is-today');
      await expect(today.locator('[data-week-event]')).toHaveCount(4);
      const [mark, heading, day] = await Promise.all([
        today.locator('.wk-today-mark').boundingBox(),
        today.locator('h3').boundingBox(),
        today.boundingBox()
      ]);
      // 「今天」標記維持一行字的高度，仍在標題那一行裡。
      expect(mark!.height).toBeLessThanOrEqual(48);
      expect(mark!.y).toBeGreaterThanOrEqual(heading!.y - 1);
      expect(mark!.y + mark!.height).toBeLessThanOrEqual(
        heading!.y + heading!.height + 1
      );
      expect(heading!.y + heading!.height).toBeLessThanOrEqual(
        day!.y + day!.height + 1
      );
    });
  }
});

// W12 工作臺修補（2026-12-06 C1 窗口讀回）。
test.describe('W12 workbench fixes', () => {
  // 平板寬是 88px 的圖示側欄；側欄自己可捲動，帳號區在最下面，捲到再量。
  for (const [width, percent] of [
    [769, 100],
    [769, 200],
    [961, 100],
    [961, 200],
    [1024, 100],
    [1024, 200]
  ] as const)
    test(`F-W12-05：${width}px 寬、文字 ${percent}% 時主題、患者預約頁與登出都不被內容蓋住`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await login(page);
      if (percent > 100) await doubleText(page, percent);
      const hits = await page.evaluate(() => {
        const probe = (el: Element | null) => {
          if (el === null) return 'missing';
          el.scrollIntoView({ block: 'center', behavior: 'instant' });
          const r = el.getBoundingClientRect();
          const hit = document.elementFromPoint(
            r.left + r.width / 2,
            r.top + r.height / 2
          );
          return hit !== null && el.contains(hit)
            ? 'ok'
            : `covered:${hit === null ? `null@${Math.round(r.left)},${Math.round(r.top)}` : `${hit.tagName}#${hit.id}`}`;
        };
        return {
          logout: probe(document.querySelector('#logout')),
          booking: probe(document.querySelector('.topbar a[href="/booking"]')),
          theme: probe(document.querySelector('#theme-picker'))
        };
      });
      expect(hits).toEqual({ logout: 'ok', booking: 'ok', theme: 'ok' });
      // 三個控制項都在側欄的寬度裡，沒有被推到主內容底下；側欄自己也不用左右捲。
      expect(
        await page
          .locator('.topbar')
          .evaluate((bar) => bar.scrollWidth - bar.clientWidth)
      ).toBeLessThanOrEqual(0);
      const sidebar = await page.locator('.topbar').boundingBox();
      for (const selector of [
        '#logout',
        '.topbar a[href="/booking"]',
        '#theme-picker'
      ]) {
        const box = await page.locator(selector).boundingBox();
        expect(box!.x, selector).toBeGreaterThanOrEqual(0);
        expect(box!.x + box!.width, selector).toBeLessThanOrEqual(
          sidebar!.x + sidebar!.width + 1
        );
      }
    });

  for (const role of ['admin', 'front'] as const) {
    test(`F-1201-06：${role} 導覽有「日曆審核」入口`, async ({ page }) => {
      await login(page, role);
      const link = page.getByRole('link', { name: '日曆', exact: true });
      await expect(link).toHaveAttribute('href', '/staff?calendarPilot=1');
    });
  }

  test('F-W12-06：每個台北日第一次登入跳一次今日提醒', async ({ page }) => {
    await login(page, 'admin', { dailyNotice: true });
    const notice = page.getByRole('dialog', { name: '今日提醒' });
    await expect(notice).toBeVisible();
    // 0 筆的項目不列；有沒有待辦，訊息都以「今天」開頭描述今日狀況。
    await expect(notice.locator('.confirm-dialog-message')).toContainText(
      '今天'
    );
    await expect(notice.getByRole('button')).toHaveCount(1);
    await notice.getByRole('button', { name: '我知道了' }).click();
    await expect(notice).toBeHidden();

    // 同一天再載入不再提醒。takeDailyNotice 讀鍵與（若要提醒）建立對話框在同一個
    // 同步工作裡完成，所以「已讀過該鍵」就是決定已跑完的確定訊號；沒有它，
    // 對話框數量 0 可能只是還沒輪到。
    await page.addInitScript(() => {
      // eslint-disable-next-line @typescript-eslint/unbound-method -- 以 call 呼叫原函式
      const original = Storage.prototype.getItem;
      Storage.prototype.getItem = function (key: string) {
        if (String(key).startsWith('beauessence_daily_notice:'))
          (
            window as unknown as { __dailyNoticeRead?: boolean }
          ).__dailyNoticeRead = true;
        return original.call(this, key);
      };
    });
    await page.reload();
    await expect(page.locator('#login-view')).toBeHidden();
    await expect(page.locator('#overview .section-heading h2')).toBeVisible();
    await page.waitForFunction(
      () =>
        (window as unknown as { __dailyNoticeRead?: boolean })
          .__dailyNoticeRead === true
    );
    await expect(page.getByRole('dialog', { name: '今日提醒' })).toHaveCount(0);

    // 記錄的日期早於今天，就是新的一天：再提醒一次。
    await page.evaluate(() => {
      for (const key of Object.keys(localStorage))
        if (key.startsWith('beauessence_daily_notice:'))
          localStorage.setItem(key, '2000-01-01');
    });
    await page.reload();
    await expect(page.getByRole('dialog', { name: '今日提醒' })).toBeVisible();
  });

  test('F-W12-08：圖示是 SVG 且在圓圈裡置中', async ({ page }) => {
    await login(page);
    await createBooking(page);
    await showAllAppointments(page);
    const offsets = await page.evaluate(() =>
      [
        ...document.querySelectorAll(
          '.status-icon, .appointment-primary-action > span'
        )
      ].map((circle) => {
        const svg = circle.querySelector('svg');
        if (svg === null) return Number.POSITIVE_INFINITY;
        const c = circle.getBoundingClientRect();
        const s = svg.getBoundingClientRect();
        return Math.max(
          Math.abs(c.left + c.width / 2 - (s.left + s.width / 2)),
          Math.abs(c.top + c.height / 2 - (s.top + s.height / 2))
        );
      })
    );
    expect(offsets.length).toBeGreaterThan(0);
    for (const offset of offsets) expect(offset).toBeLessThanOrEqual(1);
  });
});

// F-1201-14 盲測：1280 寬的時段「12:00–20:00」曾被拆成四行。
test('桌機的每週營業時段每段一行放得下', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await login(page, 'admin');
  await page.goto('/staff#schedule-section');
  const segments = page.locator('.st-day .st-track > *');
  await expect(segments.first()).toBeVisible();
  const lines = await segments.evaluateAll((items) =>
    items.map((item) => {
      const range = document.createRange();
      range.selectNodeContents(item);
      return new Set([...range.getClientRects()].map((rect) => rect.top)).size;
    })
  );
  expect(lines.length).toBeGreaterThan(0);
  for (const count of lines) expect(count).toBeLessThanOrEqual(1);
});
