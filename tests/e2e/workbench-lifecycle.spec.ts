import { expect, test, type Locator, type Page } from '@playwright/test';

import {
  STORAGE_KEY,
  chooseCalendarSlot,
  chooseLastCalendarSlot,
  createBooking,
  finishVisit,
  login,
  openDisclosure,
  markVisitArrived,
  seedAppointmentCopies,
  setWorkbenchTime,
  settingsReady,
  showAllAppointments,
  suppressDailyNotice,
  switchRole,
  travelBackToNow,
  travelPastAppointmentStart
} from './support/workbench.js';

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

test.describe('營運首頁指揮中心', () => {
  test('沒有待辦時保持安靜，不顯示一排零', async ({ page }) => {
    await login(page);
    await page.goto('/staff#overview');

    // 先前這裡永遠有四張卡片，數量為零也照顯示——於是「0 筆」和「3 筆」佔一樣
    // 大的版面，畫面沒辦法告訴任何人現在該做什麼。
    await expect(page.locator('#task-list .task-card')).toHaveCount(0);
    await expect(page.locator('.tasks-clear')).toContainText('沒有待辦');
    await expect(page.locator('#task-summary')).toHaveText('目前沒有待辦事項');
    await expect(page.locator('#next-up')).toContainText(
      '沒有已確認的後續預約'
    );
  });

  test('待辦依急迫性排序，零筆的不出現，最急的放大', async ({ page }) => {
    await login(page);
    await createBooking(page);
    await showAllAppointments(page);
    // 完成看診會同時產生合法的回診與 Case 待辦；Payroll 仍不進任務模型。
    await finishVisit(page);

    await page.goto('/staff#overview');
    const cards = page.locator('#task-list .task-card');
    await expect(cards.first()).toContainText('回診尚未決定');
    await expect(
      page.locator('#task-list .task-card', { hasText: '個管尚未指派' })
    ).toHaveCount(1);

    // 「取消待確認」是零筆，所以整張卡不該存在——這正是階段 4 的重點。
    await expect(
      page.locator('#task-list .task-card', { hasText: '取消待確認' })
    ).toHaveCount(0);

    // 最急的那一件放大成整列，讓版面自己說出「先處理這個」。
    const lead = page.locator('#task-list .task-card.task-lead');
    await expect(lead).toHaveCount(1);
    await expect(lead).toContainText('回診尚未決定');
    const [leadWidth, gridWidth] = await Promise.all([
      lead.evaluate((el) => Math.round(el.getBoundingClientRect().width)),
      page
        .locator('#task-list')
        .evaluate((el) => Math.round(el.getBoundingClientRect().width))
    ]);
    expect(leadWidth).toBe(gridWidth);

    // 每張卡都要說明「為什麼要處理」，否則排序的理由只存在於程式碼裡。
    await expect(lead.locator('.task-why')).not.toBeEmpty();
  });

  test('下一位只看已確認且還沒到的最早一筆', async ({ page }) => {
    await login(page);
    await createBooking(page);
    await page.goto('/staff#overview');

    // 「下一位」是櫃台整天問最多次的問題，先前首頁完全沒有。
    await expect(page.locator('#next-up')).toContainText('測試患者甲');
    await expect(page.locator('#next-up .next-up-time strong')).not.toBeEmpty();

    // 到診之後那一筆就不再是「下一位」——它已經不是 confirmed 了。
    await page.goto('/staff#appointments-section');
    await showAllAppointments(page);
    await markVisitArrived(page);

    await page.goto('/staff#overview');
    await expect(page.locator('#next-up')).toContainText(
      '沒有已確認的後續預約'
    );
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
    await page.evaluate(() => window.localStorage.clear());
    await page.reload();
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
  await openDisclosure(page, '#booking-workflow');
  const note = page.locator('#booking-privacy-note');
  await expect(note).toContainText('口頭告知');
  await expect(note.locator('a')).toHaveAttribute('href', '/privacy');
});

test.describe('櫃台處理清單', () => {
  test('是一張欄位對齊的資料表，不是一疊卡片', async ({ page }) => {
    await login(page);
    await createBooking(page);
    await showAllAppointments(page);

    const table = page.locator('#appointments table.appointment-table');
    await expect(table).toBeVisible();
    // 第一欄是批次選取。可排序的欄名帶著方向箭頭，所以用 toContainText 逐欄比對，
    // 不比整串文字。
    const headers = table.locator('thead th');
    await expect(headers).toHaveCount(7);
    for (const [index, label] of [
      '選取',
      '時間',
      '患者',
      '掛號別',
      '療程',
      '狀態',
      '處置'
    ].entries())
      await expect(headers.nth(index)).toContainText(label);

    // 表格存在的理由就是垂直對齊——同一欄在每一列的左緣要一致，否則櫃台沒辦法
    // 靠掃描比對時間與姓名，那正是卡片做不到的事。
    const rows = table.locator('tbody tr[data-appointment-card]');
    const count = await rows.count();
    expect(count).toBeGreaterThan(0);
    if (count > 1) {
      const lefts = async (index: number) =>
        rows
          .nth(index)
          .locator('td')
          .evaluateAll((cells) =>
            cells.map((cell) => Math.round(cell.getBoundingClientRect().left))
          );
      expect(await lefts(0)).toEqual(await lefts(1));
    }

    // 螢幕閱讀器要知道這張表是什麼；視覺標題在表格外面，所以用 caption。
    await expect(table.locator('caption')).toHaveText(/櫃台處理清單/);

    // 表格語意必須用 ARIA role 明確標出來。手機版把 table/tr/td 改成
    // `display: block` 來堆疊，而改變 display 會讓瀏覽器把表格語意從無障礙樹上
    // 拿掉——沒有這些 role，螢幕閱讀器在手機上就不再把它當表格。
    await expect(table).toHaveAttribute('role', 'table');
    await expect(table.locator('thead')).toHaveAttribute('role', 'rowgroup');
    await expect(table.locator('tbody')).toHaveAttribute('role', 'rowgroup');
    await expect(rows.first()).toHaveAttribute('role', 'row');
    await expect(rows.first().locator('td').first()).toHaveAttribute(
      'role',
      'cell'
    );
    await expect(table.locator('thead th').first()).toHaveAttribute(
      'role',
      'columnheader'
    );
  });

  test('手機寬度改成堆疊，每格仍帶著欄位名', async ({ page }) => {
    // 先在桌機寬度登入並建資料：手機版把工具列收進 <details>，`loginAsAdmin`
    // 等的 #logout 因此不可見。要驗的是表格的手機版版面，不是登入流程。
    await login(page);
    await createBooking(page);
    await showAllAppointments(page);
    await page.setViewportSize({ width: 390, height: 900 });

    // 第一欄是選取方塊，時間在第二欄。
    const timeCell = page
      .locator('#appointments tbody tr[data-appointment-card] td')
      .nth(1);
    // 表頭在手機上收起來，欄位名改由每一格的 ::before 帶出來——資訊不能因為
    // 表頭消失就跟著不見。
    await expect(timeCell).toHaveAttribute('data-label', '時間');
    const label = await timeCell.evaluate(
      (cell) => window.getComputedStyle(cell, '::before').content
    );
    expect(label).toContain('時間');
  });
});

test.describe('欄位排序', () => {
  test('依 APG：aria-sort 一次只有一欄，欄名是按鈕，可來回切換', async ({
    page
  }) => {
    await login(page);
    await createBooking(page);
    await showAllAppointments(page);

    const table = page.locator('#appointments table.appointment-table');
    const sorted = table.locator('thead th[aria-sort]');
    // 進場預設依時間遞增，而且**只有那一欄**帶 aria-sort。
    await expect(sorted).toHaveCount(1);
    await expect(sorted).toContainText('時間');
    await expect(sorted).toHaveAttribute('aria-sort', 'ascending');

    // 可排序的欄名要包成 button，鍵盤操作才由瀏覽器原生提供。
    await expect(
      table.locator('thead th button[data-sort-column]')
    ).toHaveCount(5);

    // 點另一欄：排序換過去，原本那欄不再帶 aria-sort（同時只有一欄）。
    await table.locator('[data-sort-column="patient"]').click();
    await expect(table.locator('thead th[aria-sort]')).toHaveCount(1);
    await expect(table.locator('thead th[aria-sort]')).toContainText('患者');
    await expect(table.locator('thead th[aria-sort]')).toHaveAttribute(
      'aria-sort',
      'ascending'
    );

    // 再點同一欄：切成遞減。
    await table.locator('[data-sort-column="patient"]').click();
    await expect(table.locator('thead th[aria-sort]')).toHaveAttribute(
      'aria-sort',
      'descending'
    );

    // 重畫會換掉整個表頭；焦點必須留在剛按的那一顆，否則鍵盤使用者每按一次
    // 就得重新找位置。
    await expect(table.locator('[data-sort-column="patient"]')).toBeFocused();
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

    const rows = page.locator('#appointments tbody tr[data-appointment-card]');
    const status = page.locator('#appointment-page-status');
    const previous = page.locator('#appointment-page-prev');
    const next = page.locator('#appointment-page-next');

    await expect(rows).toHaveCount(20);
    await expect(page.locator('#appointment-result-summary')).toHaveText(
      '共 25 筆結果，本頁顯示 20 筆（第 1 頁，共 2 頁）'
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
      '共 25 筆結果，本頁顯示 5 筆（第 2 頁，共 2 頁）'
    );
    await expect(status).toHaveText('第 2 頁，共 2 頁');
    await expect(previous).toBeEnabled();
    await expect(next).toBeDisabled();
    await expect(page.locator('#appointment-select-all')).not.toBeChecked();
    await expect(page.locator('#appointment-selection-summary')).toHaveText(
      '未選取本頁任何預約'
    );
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
    await page.locator('[data-sort-column="patient"]').click();
    await expect(status).toHaveText('第 1 頁，共 2 頁');
  });
});

test.describe('櫃台快捷鍵', () => {
  test('/ 聚焦搜尋，Alt+N 只開啟表單並聚焦第一欄', async ({ page }) => {
    await login(page);
    await page.goto('/staff#appointments-section');

    await expect(page.locator('.shortcut-hint')).toContainText('鍵盤快捷鍵');

    await page.locator('#appointment-filter-reset').focus();
    await page.keyboard.press('/');
    await expect(page.locator('#appointment-search')).toBeFocused();

    // 搜尋框是可編輯欄位；Alt+N 在這裡不能搶走輸入焦點或展開建檔流程。
    await page.keyboard.press('Alt+N');
    await expect(page.locator('#appointment-search')).toBeFocused();
    expect(
      await page
        .locator('#booking-workflow')
        .evaluate((element) => (element as HTMLDetailsElement).open)
    ).toBe(false);

    await page.locator('#appointment-filter-reset').focus();
    await page.keyboard.press('Alt+N');
    await expect(page.locator('#booking-name')).toBeFocused();
    expect(
      await page
        .locator('#booking-workflow')
        .evaluate((element) => (element as HTMLDetailsElement).open)
    ).toBe(true);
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
    expect(
      await page
        .locator('#booking-workflow')
        .evaluate((element) => (element as HTMLDetailsElement).open)
    ).toBe(false);
  });
});

test.describe('批次選取與批次操作', () => {
  test('全選在表格外、每列名稱各不相同、狀態不符時停用', async ({ page }) => {
    await login(page);
    await createBooking(page);
    await showAllAppointments(page);

    // 「全選」必須在表格外面。放進選取欄的表頭，它會變成底下每個選取方塊的
    // 欄位名，於是每一列都被唸成「全選」。
    await expect(
      page.locator('#appointment-batch-bar #appointment-select-all')
    ).toBeVisible();
    await expect(
      page.locator('table.appointment-table thead input[type="checkbox"]')
    ).toHaveCount(0);

    // 每一列的選取方塊都要有自己的名稱，且帶得出是誰。
    const firstBox = page.locator('[data-appointment-select]').first();
    await expect(firstBox).toHaveAttribute('aria-label', /選取 .+/);

    // 沒選任何一筆時批次處置停用。
    const batchNoShow = page.locator('#appointment-batch-no-show');
    await expect(batchNoShow).toBeDisabled();

    // 未到只能在預約開始後記（VISIT-TRANSITION-TIMING-2026-12-02）：還沒開始時，
    // 選了也不能批次標記未到。
    await firstBox.check();
    await expect(batchNoShow).toBeDisabled();
    await firstBox.uncheck();
    await travelPastAppointmentStart(
      page,
      page.locator('[data-appointment-card]')
    );
    await firstBox.check();
    await expect(page.locator('#appointment-selection-summary')).toHaveText(
      '本頁已選取 1 筆'
    );
    await expect(batchNoShow).toBeEnabled();

    // 全選方塊在「部分選取」時要是 indeterminate（無障礙 API 的 mixed）。
    // 這一筆是唯一一列，所以直接會是全選；改用兩列的情境在下一個測試裡。
    await page.locator('#appointment-selection-clear').click();
    await expect(page.locator('#appointment-selection-summary')).toHaveText(
      '未選取本頁任何預約'
    );
  });

  test('批次標記未到只動選取的那幾筆，並照實回報筆數', async ({ page }) => {
    await login(page);
    await createBooking(page);
    await createBooking(page, {
      name: '測試患者乙',
      phone: '0922333444'
    });
    await showAllAppointments(page);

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

    // 選到的那筆變成「未到」，另一筆完全沒被動到——批次不該波及沒勾的列。
    await expect(page.locator('#status')).toContainText('1 筆已標記未到');
    // 比對狀態欄裡的那顆 chip，不要整列比文字：「更多處置」選單裡也有一顆
    // 叫「未到」的按鈕，整列比會把還沒處理的那一列也算進去。
    const statusChips = page.locator(
      'tr[data-appointment-card] td[data-label="狀態"] .status-chip'
    );
    await expect(statusChips.filter({ hasText: '未到' })).toHaveCount(1);
    await expect(statusChips.filter({ hasText: '預約成立' })).toHaveCount(1);
  });
});

// 階段 3 把其餘四區也改成資料表。這一組驗的是「每一張表都照同一套規則做」，
// 而不是逐張重驗欄位內容——欄名會隨營運需求調整，結構規則不會。
test.describe('工作臺其餘資料表', () => {
  // 每張表的：所在分頁、選擇器、caption 關鍵字、第一欄的欄位名。
  const TABLES = [
    [
      '#schedule-section',
      '#published-schedule table.schedule-table',
      '每週固定看診時段',
      '星期'
    ],
    [
      '#accounts-section',
      '#account-list table.account-table',
      '員工帳號',
      '帳號'
    ],
    ['#audit-section', '#audit-events table.audit-table', '稽核事件', '事件']
  ] as const;

  for (const [panel, selector, caption, firstLabel] of TABLES) {
    test(`${selector} 是帶完整表格語意的資料表`, async ({ page }) => {
      await login(page);
      await page.goto(`/staff${panel}`);

      const table = page.locator(selector).first();
      await expect(table).toBeVisible();

      // 手機版用 display:block 堆疊，會讓瀏覽器把表格語意從無障礙樹拿掉，
      // 所以 role 必須明確寫出來——這是整組表格共用的規則。
      await expect(table).toHaveAttribute('role', 'table');
      await expect(table.locator('thead')).toHaveAttribute('role', 'rowgroup');
      await expect(table.locator('tbody')).toHaveAttribute('role', 'rowgroup');
      await expect(table.locator('caption')).toContainText(caption);
      await expect(table.locator('thead th').first()).toHaveAttribute(
        'role',
        'columnheader'
      );

      const firstCell = table.locator('tbody tr td').first();
      await expect(firstCell).toHaveAttribute('role', 'cell');
      // 表頭在手機上收起來，欄位名靠每一格的 data-label 帶回來。
      await expect(firstCell).toHaveAttribute('data-label', firstLabel);
    });
  }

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
      await expect(page.locator('#published-schedule table')).toHaveCount(0);
      await expect(page.locator('#draft-schedule')).toBeHidden();

      blocked = false;
      await retry.click();
      await expect(
        page.locator('#published-schedule table').first()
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
    await page.locator('#audit-filter').selectOption('governance');
    await expect(
      page.locator('#audit-events .audit-row').first()
    ).toContainText('建立帳號');
    await page.locator('#audit-filter').selectOption('schedule');
    await expect(page.locator('#audit-events')).toContainText(
      '尚無符合條件的稽核事件。'
    );
    await page.locator('#outbox-simulate').click();
    // 還沒有待同步的工作：照原本的失敗文案回報，表示按鈕與訊息都接得上。
    await expect(page.locator('#outbox-form-status')).toHaveText(
      '未能模擬同步：目前沒有待同步的日曆投影工作。'
    );
  });

  test('已發布排班沒有操作欄，草稿才有', async ({ page }) => {
    await login(page);
    await page.goto('/staff#schedule-section');

    // 只有草稿能改。不可編輯的版本留一個空的「操作」欄，會讓人以為功能壞了。
    await expect(
      page.locator('#published-schedule table').first().locator('thead th')
    ).toHaveText(['星期', '時段']);
    await expect(
      page.locator('#draft-schedule table').first().locator('thead th')
    ).toHaveText(['星期', '時段', '操作']);
  });

  test('刪除營業時間草稿的時段前，確認句寫出星期與時間', async ({ page }) => {
    await login(page);
    await page.goto('/staff#schedule-section');
    const remove = page.locator('#draft-schedule [data-remove-weekly]').first();
    const time = await remove
      .locator('xpath=ancestor::tr')
      .locator('.code')
      .innerText();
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
      '日期例外已加入'
    );
    await page.locator('[data-remove-exception="2030-12-31"]').click();
    await expect(page.locator('.confirm-dialog-message')).toContainText(
      '2030年12月31日'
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
      await openDisclosure(page, '#booking-workflow');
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
      '已加入草稿，發布後才生效。'
    );
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText('2030-01-04');
    // 刪除的是點到的那一筆，其他的留著。
    await add('2030-01-04', '17:00', '17:30');
    await expect(rows).toHaveCount(2);
    await rows.nth(1).getByRole('button', { name: '刪除' }).click();
    await page
      .locator('.confirm-dialog')
      .getByRole('button', { name: '刪除' })
      .click();
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText('2030-01-04 週五');
    await expect(rows).toContainText('14:00–15:00 會議');
    await rows.getByRole('button', { name: '刪除' }).click();
    const message = page.locator('.confirm-dialog-message');
    await expect(message).toContainText('2030年1月4日');
    await expect(message).toContainText('14:00–15:00');
    await page.getByRole('button', { name: '取消' }).click();

    await page.locator('#publish-schedule').click();
    await page.getByRole('button', { name: '發布營業時間' }).click();
    await expect(
      page.locator('#published-schedule [data-closure-row]')
    ).toHaveCount(1);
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
    await expect(
      page.locator('#overview .summary-action[href="#case-section"]')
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
    const form = page.locator('form[data-reschedule-form]').first();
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
    await card.locator('summary').click();
    await card.locator('[data-appointment-action="reschedule"]').click();
    const form = page.locator('form[data-reschedule-form]').last();
    await expect(form).toBeVisible();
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
    await card.locator('summary').click();
    await card.locator('[data-appointment-action="reschedule"]').click();

    const form = page.locator(
      `[data-reschedule-form="${before.appointmentId}"]`
    );
    await expect(form).toBeVisible();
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
    await expect(card).toContainText('A*******89');
    await expect(card).not.toContainText('A123456789');
    await card.locator('summary').click();
    await card.locator('[data-appointment-action="print_intake"]').click();
    const capture = page.locator('#synthetic-intake-capture');
    const screenId = capture.locator('.intake-screen-only');
    const printId = capture.locator('.intake-print-only');
    await expect(screenId).toHaveText('A*******89');
    await expect(screenId).toBeVisible();
    await expect(printId).toHaveText('A123456789');
    await expect(printId).toHaveCSS('display', 'none');
    await expect(page.locator('#intake-print')).toBeEmpty();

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
    await openDisclosure(page, '#booking-workflow');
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
    const card = page.locator('[data-follow-up-pending]').first();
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

  test('清單樣式下焦點那一天被約滿後，鍵盤仍進得了日期', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await login(page);
    await page.goto('/staff#appointments-section');
    await openDisclosure(page, '#booking-workflow');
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
    const card = page.locator('[data-follow-up-pending]').first();
    await expect(card).toBeVisible();
    await card.locator('[data-follow-up-book]').click();

    const phone = page.locator('#booking-phone');
    await expect(phone).toHaveValue('');
    await expect(phone).toHaveAttribute('placeholder', '0912345678');
    await expect(phone).not.toHaveAttribute('required', '');
    await page.locator('#booking-name').fill('另一位合成病患');
    await expect(phone).toHaveAttribute('required', '');
    await expect(phone).not.toHaveAttribute('placeholder', '0912345678');

    await card.locator('[data-follow-up-book]').click();
    await expect(phone).toHaveAttribute('placeholder', '0912345678');
    await page.locator('#booking-items [data-booking-item]').first().check();
    await page.locator('#booking-notice-channel').selectOption('front_desk');
    await chooseCalendarSlot(page.locator('#slots'));
    await page.locator('#booking-form button[type="submit"]').click();
    await expect(page.locator('#status')).toContainText('預約已建立');
    const patientIds = await page.evaluate((key) => {
      const state = JSON.parse(window.localStorage.getItem(key) ?? 'null');
      return state.appointments.map((item) => item.patientId);
    }, STORAGE_KEY);
    expect(patientIds).toHaveLength(2);
    expect(patientIds[1]).toBe(patientIds[0]);
    await expect(phone).toHaveValue('');
    await expect(phone).toHaveAttribute('required', '');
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

  test('登入→建立→到診→回診→刪除', async ({ page }) => {
    await login(page);
    await createBooking(page);
    await showAllAppointments(page);

    const card = page.locator('[data-appointment-card]').first();
    await expect(card).toBeVisible();
    await expect(card).toContainText('預約成立');

    // 到診再完成看診：confirmed → arrived → completed；確認彈窗依動作改文案。
    await finishVisit(page, card);
    await expect(page.locator('[data-appointment-card]').first()).toContainText(
      '已完成到診'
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

    // 存檔後該筆變成「待安排回診」的回診版卡片。
    const followUpCard = page.locator('[data-follow-up-pending]').first();
    await expect(followUpCard).toBeVisible();

    // 這一列只有三個動作、**沒有下拉選單、也沒有「刪除紀錄」**：刪除是清掉整筆
    // 看診事實，拿它表達「不用回診了」是錯的。要撤銷回診請用「取消回診」。
    await expect(followUpCard.locator('.action-menu')).toHaveCount(0);
    await expect(
      followUpCard.locator('[data-appointment-action="delete"]')
    ).toHaveCount(0);

    // 取消回診：回診需求撤銷、日曆提醒移除，但**已完成的到診紀錄要留著**。
    await followUpCard.locator('[data-follow-up-cancel]').click();
    await page.locator('.confirm-dialog button.button-danger').click();
    await expect(page.locator('#status')).toContainText('回診已取消');
    await expect(page.locator('[data-follow-up-pending]')).toHaveCount(0);

    const completedRow = page.locator('[data-appointment-card]').first();
    await expect(completedRow).toContainText('已完成到診');

    // 刪除（管理者限定）仍在。已完成的預約只剩「刪除紀錄」一個次要處置，因此它
    // **直接是一顆按鈕、不再包在「更多處置」下拉裡**——把唯一的選項藏起來只是多
    // 一次點擊。
    await expect(completedRow.locator('.action-menu')).toHaveCount(0);
    await completedRow.locator('[data-appointment-action="delete"]').click();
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
    // 打開「更多處置」選單也沒有刪除項。
    await card.locator('summary').click();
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
    await expect(empty).toContainText('今日尚無預約');
    await expect(page.locator('[data-appointment-card]')).toHaveCount(0);
  });

  test('loading：預約清單沒有獨立載入骨架', async ({ page }) => {
    await login(page);
    await page.goto('/staff#appointments-section');
    await expect(page.locator('html')).toHaveClass(/synthetic-workbench-ready/);
    await expect(page.locator('#cal-pilot-boot-status')).toBeHidden();
    await expect(page.locator('#appointments [aria-busy]')).toHaveCount(0);
    await expect(page.locator('#appointments')).not.toContainText('載入中');
  });

  test('success：建立預約後由 #status 公告', async ({ page }) => {
    await login(page);
    await createBooking(page);
    await expect(page.locator('#status')).toHaveAttribute('role', 'status');
    await expect(page.locator('#status')).toContainText('預約已建立');
  });

  for (const width of [390, 1280]) {
    test(`切換工作區後，上一個動作的成功訊息不再留在狀態列（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await login(page);
      // 登入成功訊息是先設 hash 才寫入，不能被後到的 hashchange 清掉。
      await expect(page.locator('#status')).toContainText('已登入為');
      await createBooking(page);
      await expect(page.locator('#status')).toContainText('預約已建立');
      await page.evaluate(() => {
        window.location.hash =
          window.location.hash === '#appointments-section'
            ? 'overview'
            : 'appointments-section';
      });
      await expect(page.locator('#status')).toHaveText('');
    });
  }

  test('permission denied：不渲染無權限動作，受限 hash 走狀態列', async ({
    page
  }) => {
    await login(page);
    await createBooking(page);
    await switchRole(page, 'front');
    await page.goto('/staff#appointments-section');
    await showAllAppointments(page);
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
  const LOCAL = 'http://127.0.0.1:3210';

  async function openC1Workbench(page: Page) {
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
            url: `${LOCAL}${url.pathname}${url.search}`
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
    const tools = page.locator('.topbar-tools');
    if ((await tools.getAttribute('open')) === null)
      await tools.locator('summary').click();
    await page.locator('#logout').click();
  }

  const recoveryPanel = (page: Page) =>
    page.getByRole('main', { name: '登出未完成' });

  const googleLogin = (page: Page) =>
    page.getByRole('button', { name: '使用 Google 帳號登入' });

  // F-W12-41：同一帳號在別處登出後，這台的下一個請求回 401；先前登入頁與主畫面
  // 都被藏起來，整頁空白。
  test('登入後請求收到 401 時顯示「請重新登入」卡片，主畫面藏起來', async ({
    page
  }) => {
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
    await expect(card).toContainText('帳號可能已在別處登出。');
    await expect(
      card.getByRole('heading', { name: '請重新登入' })
    ).toBeFocused();
    await expect(page.locator('.app-shell')).toHaveCount(0);
    await expect(page.locator('dialog[open]')).toHaveCount(0);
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
    const login = card.getByRole('button', { name: '重新登入' });
    await expect(login).toBeEnabled();
    await login.click();
    await expect(googleLogin(page)).toBeVisible();
    await expect(card).toBeHidden();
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
        '登出還沒完成，請按重試登出；完成前請不要離開這台電腦。'
      );
      await expect(retryButton).toBeFocused();
      // 文字沒變時螢幕閱讀器不一定重唸；按鈕的描述保證聚焦時連同原因一起唸。
      await expect(retryButton).toHaveAccessibleDescription(
        '登出還沒完成，請按重試登出；完成前請不要離開這台電腦。'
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
    test(`更多處置：Esc、點外面、焦點離開、選完即收，不超出視窗，危險項目分組（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await login(page);
      await createBooking(page);
      // 第二張卡片：量展開的清單有沒有蓋住它（seedAppointmentCopies 會重新載入）。
      await seedAppointmentCopies(page, 2);
      await showAllAppointments(page);
      const cards = page.locator('[data-appointment-card]');
      await expect(cards).toHaveCount(2);
      const menu = cards.first().locator('.action-menu');
      const summary = menu.locator('summary');
      // 以文件座標量，不受捲動影響。
      const pageBox = (target: typeof summary) =>
        target.evaluate((element) => {
          const box = element.getBoundingClientRect();
          return {
            x: box.x + window.scrollX,
            y: box.y + window.scrollY,
            width: box.width
          };
        });

      // 處置鍵各佔一整列、撐滿整格（扣掉內距）；展開前後寬度與位置都不變
      // （E2b 第三輪 #4、第四輪 #2）。
      const controlBoxes = () =>
        cards
          .first()
          .locator('.appointment-controls')
          .evaluate((element) => {
            const cell = element.closest('td')!;
            const style = getComputedStyle(cell);
            return {
              inner:
                cell.clientWidth -
                parseFloat(style.paddingLeft) -
                parseFloat(style.paddingRight),
              boxes: [...element.children].map((child) => {
                const box = child.getBoundingClientRect();
                return { x: box.x + window.scrollX, width: box.width };
              })
            };
          });

      // 鍵盤打開、Esc 收起，焦點回到開關（workbench-4）。
      await summary.focus();
      const closed = await pageBox(summary);
      const closedControls = await controlBoxes();
      expect(closedControls.boxes.length).toBeGreaterThanOrEqual(2);
      for (const box of closedControls.boxes)
        expect(box.width).toBeGreaterThanOrEqual(closedControls.inner - 1);
      await page.keyboard.press('Enter');
      await expect(menu).toHaveAttribute('open', '');
      // 展開前後開關不動（#7）。
      const opened = await pageBox(summary);
      expect(Math.abs(opened.x - closed.x)).toBeLessThanOrEqual(1);
      expect(Math.abs(opened.y - closed.y)).toBeLessThanOrEqual(1);
      const openedControls = await controlBoxes();
      openedControls.boxes.forEach((box, index) => {
        const before = closedControls.boxes[index]!;
        expect(Math.abs(box.width - before.width)).toBeLessThanOrEqual(1);
        expect(Math.abs(box.x - before.x)).toBeLessThanOrEqual(1);
      });
      // 清單在正常排版流裡，把下一張卡片往下推，不蓋住它（E2b 第三輪 #4）。
      await expect(menu.locator('.action-menu-list')).toHaveCSS(
        'position',
        'static'
      );
      const listBottom = await menu
        .locator('.action-menu-list')
        .evaluate((element) => element.getBoundingClientRect().bottom);
      const nextTop = await cards
        .nth(1)
        .evaluate((element) => element.getBoundingClientRect().top);
      expect(listBottom).toBeLessThanOrEqual(nextTop);
      // 卡片內就地展開，320 寬也不超出視窗（F-1201-08、workbench-A3）。
      const list = await menu.locator('.action-menu-list').boundingBox();
      expect(list).not.toBeNull();
      expect(list!.x).toBeGreaterThanOrEqual(0);
      expect(list!.x + list!.width).toBeLessThanOrEqual(width);
      // 危險處置自成一組排在最後，和常用項目至少隔 16px（workbench-A5）。
      await expect(
        menu.locator('.action-menu-danger [data-appointment-action]')
      ).toHaveText(['取消預約', '刪除紀錄']);
      const gap = await menu.evaluate((element) => {
        const group = element.querySelector('.action-menu-danger');
        const common = group?.previousElementSibling;
        const first = group?.querySelector('button');
        if (!common || !first) return -1;
        return (
          first.getBoundingClientRect().top -
          common.getBoundingClientRect().bottom
        );
      });
      expect(gap).toBeGreaterThanOrEqual(16);
      // 展開時版面不跳、頁面不被撐出橫向捲動（#7、#2）。
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth
        )
      ).toBeLessThanOrEqual(1);
      await page.keyboard.press('Escape');
      await expect(menu).not.toHaveAttribute('open');
      await expect(summary).toBeFocused();

      // 點外面就收。
      await summary.click();
      await expect(menu).toHaveAttribute('open', '');
      await page.locator('#appointments-heading').dispatchEvent('pointerdown');
      await expect(menu).not.toHaveAttribute('open');

      // 焦點離開就收。
      await summary.click();
      await expect(menu).toHaveAttribute('open', '');
      await page.locator('#appointment-search').focus();
      await expect(menu).not.toHaveAttribute('open');

      // 選完一項就收：改期表單打開、選單不再蓋在上面。
      await summary.click();
      await menu.locator('[data-appointment-action="reschedule"]').click();
      await expect(menu).not.toHaveAttribute('open');
      await expect(
        page.locator('[data-reschedule-form]').first()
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
      await expect(page.locator('#status')).toContainText('看診當天才能記到診');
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
      const menu = page.locator('[data-appointment-card] .action-menu').first();
      await menu.locator('summary').click();
      await menu.locator('[data-appointment-action="cancel"]').click();
      const dialog = page.locator('dialog.confirm-dialog');
      await expect(dialog.locator('.confirm-dialog-title')).toHaveText(
        '取消這筆預約？'
      );
      await expect(dialog.locator('.confirm-dialog-message')).toContainText(
        '測試患者甲'
      );
      await expect(dialog.locator('.button-danger')).toHaveText('確定取消這筆');
      await expect(dialog.locator('.button-secondary')).toHaveText('返回');
      await dialog.locator('.button-secondary').click();
      await expect(dialog).toBeHidden();
      await expect(
        page.locator('[data-appointment-card]').first()
      ).toContainText('預約成立');

      // 刪除理由不預選；漏選時框內有中文說明與 aria-invalid，不關框（#6、#8）。
      await menu.locator('summary').click();
      await menu.locator('[data-appointment-action="delete"]').click();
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

    test(`建立預約後焦點在結果訊息、週切換鍵 44px、設定選單可收（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await login(page);
      await createBooking(page);
      // workbench-A1：表單收起後焦點不掉到 body，訊息看得到，日期時間不拆行。
      const status = page.locator('#status');
      await expect(status).toBeFocused();
      await expect(status).toBeInViewport();
      // 年、月日、星期、時間各自不斷行（#9）；年與月日分段，320 寬放大文字時才放得下
      // （E2b 第六輪）。
      await expect(status.locator('.nowrap').first()).toHaveText(/^\d{4}年$/);
      await expect(status.locator('.nowrap').nth(1)).toHaveText(
        /^\d{1,2}月\d{1,2}日$/
      );
      await expect(status.locator('.nowrap').first()).toHaveCSS(
        'white-space',
        'nowrap'
      );
      // 整句是 #status 唯一的文字子元素（重試鈕另計）＝一個 flex 項目，片段在它裡面
      // 行內排版：彼此之間的空格還在，前半句不被擠成一兩字一行，320／390 寬回到兩三行
      // （E2b 第三輪 #1）。flex 項目的 computed display 一律是 block，所以不量 display；
      // 行數用 Range 的行框依 top 去重計（第五輪 B1）。
      const sentence = status.locator('.nowrap').first().locator('..');
      expect(
        await status.evaluate(
          (element) =>
            [...element.children].filter((child) => !child.matches('button'))
              .length
        )
      ).toBe(1);
      expect(
        await sentence.evaluate((element) => element.parentElement?.id ?? '')
      ).toBe('status');
      await expect(sentence).toHaveText(
        /\d{4}年\d{1,2}月\d{1,2}日 星期. \d{1,2}:\d{2}/
      );
      const lines = await sentence.evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        const tops = [...range.getClientRects()]
          .map((rect) => rect.top)
          .sort((a, b) => a - b);
        return tops.filter(
          (top, index) => index === 0 || top - tops[index - 1]! > 2
        ).length;
      });
      expect(lines).toBeGreaterThanOrEqual(1);
      expect(lines).toBeLessThanOrEqual(3);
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
      await openDisclosure(page, '#week-calendar-disclosure');
      for (const id of ['#week-prev', '#week-next']) {
        const size = await page.locator(id).boundingBox();
        expect(size!.width).toBeGreaterThanOrEqual(44);
        expect(size!.height).toBeGreaterThanOrEqual(44);
      }

      // F-1201-16、workbench-A2：手機的設定鈕寫出「設定」，Esc、點外面、換主題都會收，
      // 登出排在最後。
      const tools = page.locator('.topbar-tools');
      const toggle = tools.locator('summary');
      await expect(toggle).toContainText('設定');
      await toggle.focus();
      await page.keyboard.press('Enter');
      await expect(tools).toHaveAttribute('open', '');
      await expect(tools.locator('.topbar-actions > *').last()).toHaveId(
        'logout'
      );
      await page.keyboard.press('Escape');
      await expect(tools).not.toHaveAttribute('open');
      await expect(toggle).toBeFocused();
      await toggle.click();
      await page.locator('#status').dispatchEvent('pointerdown');
      await expect(tools).not.toHaveAttribute('open');
      await toggle.click();
      await page.locator('#theme-picker').selectOption('warm');
      await expect(tools).not.toHaveAttribute('open');
    });
  }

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
      await expect(form.locator('.field-error')).toContainText(
        '請選擇醫師指示。'
      );
      // 說明在 label 外，用 aria-describedby 連到欄位，不併進欄位名稱（N-b）；⚠ 是
      // aria-hidden，描述只有那句話（E2b 第四輪 #5）。
      await expect(form.locator('label .field-error')).toHaveCount(0);
      const errorId = await form.locator('.field-error').getAttribute('id');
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
          error: box('.field-error')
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
      await expect(form.locator('.field-error')).toHaveCount(0);
    });
  }

  for (const width of [390, 600]) {
    test(`篩選列最多兩欄，下拉放得下最長的選項文字（${width}px）`, async ({
      page
    }) => {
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
      expect(selects).toHaveLength(2);
      expect(Math.abs(selects[0]!.top - selects[1]!.top)).toBeLessThanOrEqual(
        1
      );
      // 箭頭約 16px。
      for (const select of selects)
        expect(select.room, select.id).toBeGreaterThanOrEqual(select.text + 16);
    });
  }

  test('1280 寬清單：日期、星期、療程與短值不被拆行（ART-D3、E2b 第四輪 #4）', async ({
    page
  }) => {
    // 固定在第一個可選時段就是 12/31 的時刻：createBooking 那一列的日期也是
    // 「12月31日」，用文字找列會同時找到兩列，所以下面用代碼找。
    await page.clock.setFixedTime(new Date('2026-12-30T20:00:00+08:00'));
    await page.setViewportSize({ width: 1280, height: 800 });
    await login(page);
    await createBooking(page);
    // 最長的完整日期（兩位數月、日）是最容易把表格撐寬的一列（比照 ui-redesign）。
    await page.evaluate((key) => {
      const state = JSON.parse(window.localStorage.getItem(key) ?? 'null');
      const source = state.appointments.at(-1);
      state.appointments.push({
        ...source,
        id: 'appointment_long_date',
        startsAt: '2026-12-31T04:00:00.000Z'
      });
      window.localStorage.setItem(key, JSON.stringify(state));
    }, STORAGE_KEY);
    await page.reload();
    await showAllAppointments(page);
    const row = page.locator('[data-appointment-card="appointment_long_date"]');
    // 每個片段都只有一個行框；只能在片段之間換行。
    const pieces = await row.evaluate((element) =>
      [
        ...element.querySelectorAll(
          '.cell-date .nowrap, .detail-line .nowrap, td[data-label="療程"] .nowrap'
        )
      ].map((piece) => ({
        text: piece.textContent ?? '',
        lines: piece.getClientRects().length
      }))
    );
    const texts = pieces.map((piece) => piece.text);
    // 「2026年12月31日」整段一個片段，只在日期與星期之間換行（W2）。
    expect(texts).toContain('2026年12月31日');
    expect(texts.some((text) => /^星期.$/.test(text))).toBe(true);
    expect(texts).toContain('國籍：本國');
    for (const piece of pieces) expect(piece.lines, piece.text).toBe(1);
    // 不因此把表格撐出清單外，也不撐出整頁橫捲（E2b 第六輪：曾凸出 31px）。
    expect(
      await page
        .locator('#appointments')
        .evaluate(
          (element) =>
            element.querySelector('table')!.getBoundingClientRect().right -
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
      await openDisclosure(page, '#week-calendar-disclosure');
      // #7：手機行程表的事件也有圖示，而且看得見。
      const icon = page.locator('.wv-agenda .wv-event-icon').first();
      await expect(icon).toBeVisible();
      const iconBox = await icon.boundingBox();
      expect(iconBox!.width).toBeGreaterThanOrEqual(12);
      // #3：日期是「12月2日」「星期三」，不再是「02」「週三」。
      await expect(page.locator('.wv-agenda-date b').first()).toHaveText(
        /^\d{1,2}月\d{1,2}日$/
      );
      await expect(page.locator('.wv-agenda-date span').first()).toHaveText(
        /^星期./
      );
      // 療程整句換行、不截成「初診 · …」；事件卡和外框右緣留內距（E2b 第三輪 #6）。
      const copy = page.locator('.wv-agenda-copy > span').first();
      await expect(copy).not.toHaveCSS('text-overflow', 'ellipsis');
      expect(
        await copy.evaluate(
          (element) => element.scrollWidth - element.clientWidth
        )
      ).toBeLessThanOrEqual(0);
      const inset = await page
        .locator('.wv-agenda-event')
        .first()
        .evaluate(
          (element) =>
            element.closest('.week-view')!.getBoundingClientRect().right -
            element.getBoundingClientRect().right
        );
      expect(inset).toBeGreaterThanOrEqual(4);
      // #10：勾選項目的可點區域至少 44px。
      for (const selector of [
        '.batch-bar > label',
        '#booking-items .tag-option'
      ]) {
        const target = page.locator(selector).first();
        await target.evaluate((element) =>
          element.closest('details')?.setAttribute('open', '')
        );
        const box = await target.boundingBox();
        expect(box!.height, selector).toBeGreaterThanOrEqual(44);
      }
    });
  }

  for (const width of [320, 390, 600]) {
    test(`文字 200%：卡片處置鍵換列、字與圖示不溢出按鈕、不撐出橫捲（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await login(page);
      await createBooking(page);
      await showAllAppointments(page);
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '200%';
      });
      const controls = page
        .locator('[data-appointment-card] .appointment-controls')
        .first();
      // E2b 第三輪 #3：「修改備註」的字、✎、⌄ 都留在自己的按鈕裡，兩顆不重疊。
      const spill = await controls.evaluate((element) =>
        [
          ...element.querySelectorAll(
            ':scope > .button, :scope > .appointment-note-button, .action-menu > summary'
          )
        ].map((control) => {
          const box = control.getBoundingClientRect();
          return Math.max(
            0,
            ...[...control.querySelectorAll('*')].map((child) => {
              const inner = child.getBoundingClientRect();
              return Math.max(box.left - inner.left, inner.right - box.right);
            }),
            control.scrollWidth - control.clientWidth
          );
        })
      );
      expect(spill.length).toBeGreaterThanOrEqual(2);
      for (const value of spill) expect(value).toBeLessThanOrEqual(1);
      const boxes = await controls.evaluate((element) =>
        [...element.children].map((child) => {
          const box = child.getBoundingClientRect();
          return { top: box.top, bottom: box.bottom };
        })
      );
      for (let index = 1; index < boxes.length; index += 1)
        expect(boxes[index]!.top).toBeGreaterThanOrEqual(
          boxes[index - 1]!.bottom - 1
        );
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

  test('320 寬、文字 200%：選單與刪除確認框都不撐出橫捲、按鈕不拆字（#1、#2）', async ({
    page
  }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await login(page);
    await createBooking(page);
    await showAllAppointments(page);
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '200%';
    });
    const overflow = () =>
      page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth
      );
    // 批次列的按鈕不比列本身寬（先前溢出 12px）。
    const bar = await page
      .locator('#appointment-batch-bar')
      .evaluate((element) => element.scrollWidth - element.clientWidth);
    expect(bar).toBeLessThanOrEqual(1);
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
    const menu = page.locator('[data-appointment-card] .action-menu').first();
    await menu.locator('summary').click();
    expect(await overflow()).toBeLessThanOrEqual(1);
    await menu.locator('[data-appointment-action="delete"]').click();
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
      await expect(
        page.locator(`#week-view [data-week-event="${targetId}"]`)
      ).toHaveCount(1);
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(resolve))
      );
      // 切到全部狀態，建立後清單才有那張卡片可捲；再換回總覽，createBooking 的
      // goto 才是同頁的 hash 導覽，篩選不會被重設。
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
            covered: box.top < box.statusBottom,
            inView: box.top < box.viewport
          };
        })
        .toMatchObject({ sticky: true, covered: false, inView: true });

      // 點週檢視事件 → 捲到清單裡那一列。減少動態時點下去當下就到位；平滑捲動要
      // 下一格才開始動，先前寫死 smooth 時這裡仍是 0（約 600ms 內經過 30 個位置）。
      // 不比之後每一格是否相同：清單重畫時的捲動錨定會微調位置，與動效無關。
      await openDisclosure(page, '#week-calendar-disclosure');
      const [before, after] = await page.evaluate((id) => {
        window.scrollTo(0, 0);
        const start = window.scrollY;
        document
          .querySelector<HTMLButtonElement>(
            `#week-view [data-week-event="${id}"]`
          )!
          .click();
        return [start, window.scrollY];
      }, targetId);
      expect(after, `${before} → ${after}`).toBeGreaterThan(before);
      const row = await placement(`[data-appointment-card="${targetId}"]`);
      expect(row.top, JSON.stringify(row)).toBeGreaterThanOrEqual(
        row.sticky ? row.statusBottom : 0
      );
      expect(row.top, JSON.stringify(row)).toBeLessThan(row.viewport);

      // 滑鼠停在按鈕與週事件上不上浮（workbench-16、booking-20）。
      // 週事件取最後一個：桌機日期欄裡相鄰時段的事件會並排重疊，最後畫的在最上層。
      for (const selector of ['#week-today', '#week-view [data-week-event]']) {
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
      const flashed = page
        .locator(
          `[data-appointment-card]:not([data-appointment-card="${targetId}"])`
        )
        .first();
      await flashed.evaluate((element) => element.classList.add('is-flash'));
      await flashed.locator('td').last().hover();
      await expect
        .poll(() =>
          flashed.evaluate((element) => {
            const probe = document.createElement('div');
            probe.style.backgroundColor = 'var(--forest-light)';
            document.body.append(probe);
            const expected = getComputedStyle(probe).backgroundColor;
            probe.remove();
            const cell = element.querySelector('td')!;
            return getComputedStyle(cell).backgroundColor === expected;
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
    ({ key, longName }) => {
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
          startsAt: '2026-12-31T04:00:00.000Z',
          itemLabel: '鼻中膈彎曲、下鼻甲 RF'
        },
        {
          ...source,
          id: 'appointment_w2_latin',
          patientId: 'patient_w2_latin',
          startsAt: '2026-12-31T04:30:00.000Z'
        }
      );
      window.localStorage.setItem(key, JSON.stringify(state));
    },
    { key: STORAGE_KEY, longName: LONG_NAME }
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

const focusedRow = (page: Page) =>
  page.evaluate(
    () =>
      document.activeElement
        ?.closest('[data-appointment-card]')
        ?.getAttribute('data-appointment-card') ?? null
  );

/** 一列裡最後一個可聚焦的處置（「更多處置」的 summary 或最後一顆按鈕）。 */
const lastControl = (card: Locator) =>
  card.locator('.appointment-controls').locator('button, summary').last();

test.describe('W2 工作臺鍵盤操作與版面', () => {
  for (const width of W2_WIDTHS) {
    test(`清單：長姓名不撐出橫捲、時間至多兩行、「·」不在行首行尾、處置看得到（${width}px）`, async ({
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
        const lineCount = (element: Element) => {
          const tops: number[] = [];
          const walker = document.createTreeWalker(
            element,
            NodeFilter.SHOW_TEXT
          );
          const range = document.createRange();
          while (walker.nextNode()) {
            const node = walker.currentNode as Text;
            for (let index = 0; index < node.data.length; index += 1) {
              if (node.data[index]!.trim() === '') continue;
              range.setStart(node, index);
              range.setEnd(node, index + 1);
              const box = range.getBoundingClientRect();
              if (
                box.width > 0 &&
                !tops.some((seen) => Math.abs(seen - box.top) < 4)
              )
                tops.push(box.top);
            }
          }
          return tops.length;
        };
        const listBox = list.getBoundingClientRect();
        return [...list.querySelectorAll('tr[data-appointment-card]')].map(
          (row) => {
            const name = row.querySelector('td[data-label="患者"] > strong')!;
            const detail = row.querySelector('.detail-line')!;
            const detailLeft = detail.getBoundingClientRect().left;
            const pieces = [...detail.querySelectorAll(':scope > .nowrap')];
            const action = row
              .querySelector('.appointment-controls > :last-child')!
              .getBoundingClientRect();
            return {
              id: row.getAttribute('data-appointment-card'),
              timeLines: lineCount(row.querySelector('td[data-label="時間"]')!),
              nameClipped: name.scrollWidth - name.clientWidth,
              // 看得見的「·」只由樣式畫在每段左側的間距裡；換行後排在行首的那一段，
              // 它的「·」落在 overflow 裁切範圍外，所以不在行首也不在行尾。文字裡的
              // 「 · 」是視覺隱藏的，複製與搜尋仍分得開段落。
              hiddenSeparators: [
                ...detail.querySelectorAll(':scope > .visually-hidden')
              ].map((separator) => ({
                text: separator.textContent,
                width: separator.getBoundingClientRect().width
              })),
              pieceCount: pieces.length,
              clip: getComputedStyle(detail).overflowX,
              separators: pieces
                .slice(1)
                .map((piece) => getComputedStyle(piece, '::before').content),
              wrappedPieces: pieces
                .slice(1)
                .filter(
                  (piece) =>
                    Math.abs(piece.getBoundingClientRect().left - detailLeft) <
                    1
                ).length,
              actionInView:
                action.left >= listBox.left - 1 &&
                action.right <= Math.min(listBox.right, innerWidth) + 1
            };
          }
        );
      });
      expect(layout.length).toBeGreaterThanOrEqual(3);
      for (const row of layout) {
        // ART-D3：每格至多兩行（桌機「2026年12月31日／星期四 14:00」）。
        expect(row.timeLines, row.id!).toBeLessThanOrEqual(2);
        expect(row.nameClipped, row.id!).toBeLessThanOrEqual(1);
        expect(row.hiddenSeparators, row.id!).toHaveLength(row.pieceCount - 1);
        for (const separator of row.hiddenSeparators) {
          expect(separator.text, row.id!).toBe(' · ');
          expect(separator.width, row.id!).toBeLessThanOrEqual(1);
        }
        expect(['hidden', 'clip'], row.id!).toContain(row.clip);
        for (const separator of row.separators)
          expect(separator, row.id!).toMatch(/^"·"/);
        // workbench-A7：769～1279 寬表格在清單內橫捲，「更多處置」仍看得到。
        expect(row.actionInView, row.id!).toBe(true);
      }
      // 頓號兩側不多出空白（320 寬時頓號曾自成一個 flex 項目，兩側各多一段間距）。
      const comma = await page
        .locator(
          '[data-appointment-card="appointment_w2_long"] td[data-label="療程"]'
        )
        .evaluate((cell) => {
          const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
          while (walker.nextNode()) {
            const node = walker.currentNode as Text;
            const index = node.data.indexOf('、');
            if (index < 0) continue;
            const range = document.createRange();
            range.setStart(node, index);
            range.setEnd(node, index + 1);
            const mark = range.getBoundingClientRect();
            const before = (
              node.previousSibling as Element
            ).getBoundingClientRect();
            const after = (node.nextSibling as Element).getBoundingClientRect();
            return {
              before: mark.left - before.right,
              after:
                Math.abs(after.top - mark.top) < 4 ? after.left - mark.right : 0
            };
          }
          return null;
        });
      expect(comma).not.toBeNull();
      expect(comma!.before).toBeLessThanOrEqual(2);
      expect(comma!.after).toBeLessThanOrEqual(2);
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
      // 1024 寬起，處置欄窄到只剩最寬那顆鍵，不蓋住狀態欄（盲測：曾寬 398px、蓋住
      // 療程與狀態）。表格仍比清單寬時，捲到底就看得到，而且有「右邊還有」的提示。
      if (width >= 1024) {
        const columns = await page.locator('#appointments').evaluate((list) => {
          const row = list.querySelector('[data-appointment-card]')!;
          const action = row.querySelector('td[data-label="處置"]')!;
          const overflow = list.scrollWidth - list.clientWidth;
          list.scrollLeft = list.scrollWidth;
          return {
            overflow,
            actionWidth: action.getBoundingClientRect().width,
            hint: getComputedStyle(action, '::before').content,
            covered:
              row
                .querySelector('td[data-label="狀態"]')!
                .getBoundingClientRect().right -
              action.getBoundingClientRect().left
          };
        });
        // 1280 寬表格放得下，處置鍵維持一排；清單不到 64rem 時才改上下排。
        if (width < 1280) expect(columns.actionWidth).toBeLessThan(220);
        expect(columns.covered).toBeLessThanOrEqual(1);
        if (columns.overflow > 1) expect(columns.hint).toBe('""');
      }
      // 320 寬患者資訊一定會換行：換到行首的那一段，「·」被裁掉而不是擠在行首。
      if (width === 320)
        expect(layout.some((row) => row.wrappedPieces > 0)).toBe(true);
      // 打開第一列的「更多處置」：選單完整、不被下一列的處置格蓋住、不撐出橫捲。
      const menu = page.locator('[data-appointment-card] .action-menu').first();
      await menu.locator('summary').click();
      const menuList = menu.locator('.action-menu-list');
      await expect(menuList).toBeVisible();
      const [listBox, menuBox] = await Promise.all([
        page.locator('#appointments').boundingBox(),
        menuList.boundingBox()
      ]);
      expect(menuBox!.x).toBeGreaterThanOrEqual(listBox!.x - 1);
      expect(menuBox!.x + menuBox!.width).toBeLessThanOrEqual(
        Math.min(listBox!.x + listBox!.width, width) + 1
      );
      const lastAction = menuList.locator('button').last();
      // elementFromPoint 對視窗外的點一律回 null：選單在視窗下緣展開時，WebKit 捲動
      // summary 的位置不同，最後一顆會落在視窗外而誤判（#678 CI flaky）。先捲進視窗再看。
      await lastAction.scrollIntoViewIfNeeded();
      const onTop = await lastAction.evaluate((button) => {
        const box = button.getBoundingClientRect();
        const top = document.elementFromPoint(
          box.left + box.width / 2,
          box.top + box.height / 2
        );
        return top === button || button.contains(top);
      });
      expect(onTop).toBe(true);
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
      await openDisclosure(page, '#week-calendar-disclosure');
      const event = page.locator(`#week-view [data-week-event="${targetId}"]`);
      await expect(event).toHaveCount(1);
      // 開機時依 hash 捲到分頁頂端的那一次在 rAF 裡，先讓它跑完（見 M 的測試）。
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(resolve))
      );
      // workbench-6：Enter 之後焦點在那一列，不留在已捲出畫面的事件上。
      await event.focus();
      await page.keyboard.press('Enter');
      await expect.poll(() => focusedRow(page)).toBe(targetId);

      // WS-3：鍵盤選時段後焦點留在同一顆時段鍵。
      await openDisclosure(page, '#booking-workflow');
      // 要兩個以上時段的日子：傍晚時當天可能只剩一個。
      await page
        .locator('#slots [data-slot-day]:not(.is-empty)')
        .filter({ hasNot: page.locator('.sc-count', { hasText: /^1$/ }) })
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
      // 時段已選，所以是五個欄位加「療程」「告知方式」兩組。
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
      await expect(page.locator('#booking-form-status')).toContainText(
        '有 7 處要補上或修正'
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
      await openDisclosure(page, '#week-calendar-disclosure');
      const event = page.locator(`#week-view [data-week-event="${doneId}"]`);
      await expect(event).toHaveClass(/wv-done/);
      await expect(event).toHaveCSS('border-left-style', 'dashed');
      // filter({ has }) 從外層元素往內找，不能帶 #week-view 這個祖先。
      const inner = page.locator(`[data-week-event="${doneId}"]`);
      if (width <= 768) {
        // 手機行程表：那一天說「沒有待到診的預約」，不是「尚無預約」。
        const day = page.locator('.wv-agenda-day').filter({ has: inner });
        await expect(day.locator('.wv-agenda-empty')).toHaveText(
          '沒有待到診的預約'
        );
        // 營業時段 14px，不吃瀏覽器預設的 13.33px（workbench-18）。
        await expect(day.locator('.wv-agenda-date small')).toHaveCSS(
          'font-size',
          '14px'
        );
      } else {
        const cell = page.locator('.wv-date-cell').filter({ has: inner });
        await expect(cell).toHaveAttribute('aria-label', /沒有待到診的預約/);
        // 桌機日欄也寫出看得見的字，和手機一致；沒有預約的日欄寫「尚無預約」。
        await expect(cell.locator('.wv-agenda-empty')).toHaveText(
          '沒有待到診的預約'
        );
        await expect(
          page.locator('.wv-date-cell > .wv-agenda-empty', {
            hasText: '尚無預約'
          })
        ).not.toHaveCount(0);
      }
    });
  }

  for (const width of [320, 390, 600] as const) {
    test(`手機卡片：值靠左同一條線、勾選後批次列黏在頂端、表單接在卡片下（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await login(page);
      await createBooking(page);
      await seedAppointmentCopies(page, 6);
      await showAllAppointments(page);
      const card = page.locator('[data-appointment-card]').first();
      // workbench-A15：值的左緣對齊同一條線；勾選框在右上角，可點區 44px。
      const lefts = await card.evaluate((row) =>
        ['時間', '患者', '療程', '狀態'].map((label) =>
          Math.round(
            row
              .querySelector(`td[data-label="${label}"] > *`)!
              .getBoundingClientRect().left
          )
        )
      );
      expect(Math.max(...lefts) - Math.min(...lefts)).toBeLessThanOrEqual(1);
      const hit = await card.locator('.row-select-hit').boundingBox();
      expect(hit!.width).toBeGreaterThanOrEqual(44);
      expect(hit!.height).toBeGreaterThanOrEqual(44);
      // workbench-A9：勾選後往下捲，完整批次列離開畫面，一行精簡版黏在頂端；
      // 完整版還在畫面上時精簡版不出現。
      const box = card.locator('[data-appointment-select]');
      const compact = page.locator('#appointment-batch-compact');
      await box.check();
      await expect(compact).toBeHidden();
      await page.evaluate(() => window.scrollBy(0, 1200));
      await expect(compact).toBeVisible();
      await expect(compact).toContainText('已選 1 筆');
      await twoFrames(page);
      const bar = await compact.boundingBox();
      // 失敗時一併印出位置與樣式，看得出是沒黏住還是被推到別處。
      const where = await page.evaluate(() => {
        const element = document.querySelector('#appointment-batch-compact')!;
        const style = getComputedStyle(element);
        return JSON.stringify({
          scrollY: window.scrollY,
          position: style.position,
          top: style.top,
          visibility: style.visibility,
          full: document
            .querySelector('#appointment-batch-bar')!
            .getBoundingClientRect().top,
          section: document
            .querySelector('#appointments-section')!
            .getBoundingClientRect().bottom
        });
      });
      expect(bar!.y, where).toBeGreaterThanOrEqual(-1);
      expect(bar!.y, where).toBeLessThan(120);
      expect(bar!.height, where).toBeLessThanOrEqual(60);
      // 精簡版的按鈕和完整版同一條路徑：可按、可點區 44px。
      const compactCancel = compact.locator('[data-batch-action="cancel"]');
      await expect(compactCancel).toBeEnabled();
      expect(
        (await compactCancel.boundingBox())!.height
      ).toBeGreaterThanOrEqual(44);
      await box.uncheck();
      await expect(compact).toBeHidden();
      // workbench-A10：展開的備註表單接在自己那張卡片下緣，和下一張卡隔開。
      const id = await card.getAttribute('data-appointment-card');
      await card.locator('[data-notes-toggle]').click();
      const forms = page.locator(`[data-appointment-forms="${id}"]`);
      await expect(forms.locator('[data-notes-form]')).toBeVisible();
      const [cardBox, formBox, nextBox] = await Promise.all([
        card.boundingBox(),
        forms.boundingBox(),
        page.locator('[data-appointment-card]').nth(1).boundingBox()
      ]);
      expect(
        Math.abs(formBox!.y - (cardBox!.y + cardBox!.height))
      ).toBeLessThanOrEqual(1);
      expect(
        nextBox!.y - (formBox!.y + formBox!.height)
      ).toBeGreaterThanOrEqual(8);
      await expect(forms).toHaveCSS('border-left-width', '1px');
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
      await openDisclosure(page, '#booking-workflow');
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
          expect(error.gap, error.id).toBeGreaterThanOrEqual(0);
          expect(error.gap, error.id).toBeLessThanOrEqual(24);
          expect(error.dx, error.id).toBeLessThanOrEqual(2);
        }
      };

      // 全部漏填：五個欄位加「療程」「時段」「告知方式」三組，共 8 處，焦點在姓名。
      await submit.focus();
      await page.keyboard.press('Enter');
      await expect(page.locator('#booking-name')).toBeFocused();
      await expect(page.locator('#booking-form-status')).toContainText(
        '有 8 處要補上或修正'
      );
      expectUnder(await placement(), [
        'booking-name',
        'booking-phone',
        'booking-birth-month',
        'booking-birth-day',
        'booking-nationality',
        'booking-items',
        'booking-slot-group',
        'booking-notice-channel'
      ]);
      await expect(
        page.locator('#booking-slot-group')
      ).toHaveAccessibleDescription('請在上方「可預約時段」選一個時間。');

      // 格式錯：電話「abc」、月份 13。補好的姓名說明立刻收掉。
      await page.locator('#booking-name').fill('測試患者丁');
      await expect(page.locator('#booking-name-error')).toHaveCount(0);
      await page.locator('#booking-phone').fill('abc');
      await page.locator('#booking-birth-month').fill('13');
      await page.locator('#booking-birth-day').fill('5');
      await page.locator('#booking-nationality').selectOption('domestic');
      await submit.focus();
      await page.keyboard.press('Enter');
      const phone = page.locator('#booking-phone');
      await expect(phone).toBeFocused();
      await expect(phone).toHaveAttribute('aria-invalid', 'true');
      await expect(phone).toHaveAccessibleDescription(
        '本國電話請填 09 開頭的 10 碼手機，例如 0912345678。'
      );
      // 改選外國：換成外國的說明與國碼提示；改回本國就收掉提示。
      const phoneHint = page.locator('#booking-phone-hint');
      await page.locator('#booking-nationality').selectOption('foreign');
      await expect(phone).toHaveAccessibleDescription('電話請填 8–20 位數字。');
      await expect(phoneHint).toHaveText('請填含國碼、聯絡得到的電話。');
      await page.locator('#booking-nationality').selectOption('domestic');
      await expect(phoneHint).toBeEmpty();
      await expect(
        page.locator('#booking-birth-month')
      ).toHaveAccessibleDescription('月份請填 1–12 的數字。');
      expectUnder(await placement(), [
        'booking-phone',
        'booking-birth-month',
        'booking-items',
        'booking-slot-group',
        'booking-notice-channel'
      ]);
      expect(await pageOverflow(page)).toBeLessThanOrEqual(1);

      // 只剩時段沒選：焦點到月曆目前可按的日期。
      await page.locator('#booking-notice-channel').selectOption('phone');
      await phone.fill('0912345678');
      await page.locator('#booking-birth-month').fill('05');
      // P16：代約時選得到止鼾；超過 5 項先在畫面擋下，不等伺服器拒絕。
      const items = page.locator('#booking-items [data-booking-item]');
      await expect(items).toHaveCount(6);
      for (const item of await items.all()) await item.check();
      await submit.focus();
      await page.keyboard.press('Enter');
      await expect(page.locator('#booking-items-error')).toContainText(
        '最多勾選 5 項。'
      );
      for (const item of (await items.all()).slice(1)) await item.uncheck();
      await expect(page.locator('#booking-items-error')).toHaveCount(0);
      await submit.focus();
      await page.keyboard.press('Enter');
      await expect(
        page.locator('#slots [data-slot-day][tabindex="0"]')
      ).toBeFocused();
      expectUnder(await placement(), ['booking-slot-group']);
      await chooseCalendarSlot(page.locator('#slots'));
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
      await expect(page.locator('#status')).toContainText('預約已建立');
    });
  }

  // 1279 代表 1280 寬加上傳統捲軸：清單寬度不到 64rem，表格進入捲動容器。
  for (const width of [1024, 1279, 1280] as const) {
    test(`清單只有一兩列時，最後一列的「更多處置」每一項都看得到、在最上層（${width}px）`, async ({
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
        const summary = rows.last().locator('.action-menu > summary');
        await summary.click();
        const buttons = rows.last().locator('.action-menu-list button');
        await expect(buttons.first()).toBeVisible();
        for (const button of await buttons.all()) {
          await button.scrollIntoViewIfNeeded();
          expect(
            await button.evaluate(hitTest),
            `${count} 列：${await button.textContent()}`
          ).toBe(true);
        }
        await summary.click();
      }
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
      await openDisclosure(page, '#week-calendar-disclosure');
      const today = page.locator('.wv-agenda-day.wv-today');
      await expect(today.locator('[data-week-event]')).toHaveCount(4);
      const [mark, weekday, day] = await Promise.all([
        today.locator('.wv-agenda-date b').boundingBox(),
        // 直接子層的 span 是星期；營業時段在 <small> 裡。
        today.locator('.wv-agenda-date > span').boundingBox(),
        today.boundingBox()
      ]);
      // 膠囊維持一行字的高度；星期緊接在下方，仍在當天那一列裡。
      expect(mark!.height).toBeLessThanOrEqual(48);
      expect(weekday!.y).toBeGreaterThanOrEqual(mark!.y + mark!.height - 1);
      expect(weekday!.y - (mark!.y + mark!.height)).toBeLessThanOrEqual(16);
      expect(weekday!.y + weekday!.height).toBeLessThanOrEqual(
        day!.y + day!.height + 1
      );
    });
  }
});

// W12 工作臺修補（2026-12-06 C1 窗口讀回）。
test.describe('W12 workbench fixes', () => {
  test('F-W12-05：961px 寬時主題、患者預約頁與登出都不被內容蓋住', async ({
    page
  }) => {
    await page.setViewportSize({ width: 961, height: 900 });
    await login(page);
    const hits = await page.evaluate(() => {
      // 登入後頁面會把焦點與捲動帶到第一個區塊；頂欄不是 sticky，不回到頂端的話
      // 三個控制項都在視窗外，elementFromPoint 回 null，量到的不是「被蓋住」。
      window.scrollTo(0, 0);
      const probe = (el: Element | null) => {
        if (el === null) return 'missing';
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
    // 三個控制項排在同一列，沒有換行往下堆。
    const tops = await page.evaluate(() =>
      ['#logout', '.topbar a[href="/booking"]', '#theme-picker'].map(
        (selector) =>
          Math.round(
            document.querySelector(selector)!.getBoundingClientRect().top
          )
      )
    );
    expect(Math.max(...tops) - Math.min(...tops)).toBeLessThanOrEqual(12);
  });

  for (const role of ['admin', 'front'] as const) {
    test(`F-1201-06：${role} 導覽有「日曆審核」入口`, async ({ page }) => {
      await login(page, role);
      const link = page.getByRole('link', { name: '日曆審核', exact: true });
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
    await expect(page.locator('#workspace-title')).toBeVisible();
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

// F-1201-14 盲測：「時間以台北時間為準」要橫跨營業時間卡片；草稿卡放不下兩欄時
// 每週時段與日期例外上下排。否則 1280 寬的時段「12:00–20:00」被拆成四行。
test('營業時間的台北時間說明橫跨兩欄，桌機每週時段一行放得下', async ({
  page
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await login(page, 'admin');
  await page.goto('/staff#schedule-section');
  // 草稿那張（有「刪除時段」操作欄）最窄：半欄寬、表格多一欄。
  const display = page
    .locator('.schedule-display', {
      has: page.getByRole('button', { name: '刪除時段' })
    })
    .first();
  await expect(display).toBeVisible();
  const note = display.locator('> .section-description');
  await expect(note).toHaveText('時間以台北時間為準');
  const [noteBox, displayBox] = await Promise.all([
    note.boundingBox(),
    display.boundingBox()
  ]);
  expect(noteBox!.width).toBeGreaterThan(displayBox!.width * 0.8);
  const time = display.locator('td', { hasText: '–' }).first();
  await expect(time).toBeVisible();
  const lines = await time.evaluate((cell) => {
    const range = document.createRange();
    range.selectNodeContents(cell);
    return new Set([...range.getClientRects()].map((rect) => rect.top)).size;
  });
  expect(lines).toBe(1);
});
