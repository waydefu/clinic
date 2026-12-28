import { expect, type Locator, type Page } from '@playwright/test';

import { initialState } from '../../../apps/web/public/modules/state-schema.js';

/**
 * 工作臺 E2E 的共用操作。
 *
 * 為什麼要集中：登入這件事先前在四份 spec 裡各寫了一次，而且四份對「登入完成」
 * 的判斷**互相不同**——有的等 `#logout` 可見、有的等 `#login-view` 隱藏、有的等
 * `#workspace-title` 可見。那不只是重複：`#logout` 收在手機寬度會摺疊起來的工作臺
 * 設定裡，所以用它當訊號的那一份在行動版視窗下必定逾時（2026-07-26 實際踩到）。
 *
 * 收斂成一種語意：**登入閘門消失**就是登入完成。它與視窗寬度無關，也不依賴任何
 * 只在某個斷點才可見的控制項。
 */

export type WorkbenchRole = 'admin' | 'front';

/**
 * 營業時間、員工權限、公告與稽核四頁的程式與樣式是打開那一頁才載入的；用 evaluate
 * 掃畫面或量版面的測試要先等它載完，否則量到的只是「載入中」的空殼而不是內容。
 * 目前不在這四頁就立刻回來。
 */
export async function settingsReady(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const panel = document.getElementById(location.hash.slice(1));
    return (
      panel === null ||
      !/^(schedule|accounts|communications|audit)-section$/.test(panel.id) ||
      panel.hasAttribute('data-settings-ready')
    );
  });
}

export const PASSWORDS: Record<WorkbenchRole, string> = {
  admin: 'beauessence-admin',
  front: 'beauessence-front'
};

/**
 * 「今日提醒」每個台北日第一次登入會跳出一次模態框（F-W12-06），背景會 inert，
 * 會擋掉幾乎所有工作臺測試。這裡讓讀取該鍵時一律回「已看過」；不寫入 localStorage，
 * 所以不影響各測試對 localStorage 內容與長度的斷言。要測提醒本身的測試不呼叫它。
 */
export async function suppressDailyNotice(page: Page): Promise<void> {
  await page.addInitScript(() => {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- 以 call 呼叫原函式
    const original = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key: string) {
      return String(key).startsWith('beauessence_daily_notice:')
        ? '9999-12-31'
        : original.call(this, key);
    };
  });
}

/**
 * 以指定角色登入。
 *
 * `fresh` 會清掉殘留的 localStorage 並重載（沒有殘留就不重載）：合成狀態存在瀏覽器裡，跨測試殘留會讓
 * 斷言依賴執行順序。需要延續前一步狀態的測試才傳 false。
 *
 * `awaitBoot` 只用在 `fresh` 的未登入開機：工作臺開機的最後一步（bootStaffWorkbench）
 * 會把焦點放到帳號欄，在那之前登入，開機收尾的無錨點訊息會清掉之後才出現的
 * 表單狀態列（WebKit 較慢時才現形）。焦點在帳號欄就是開機完成。
 */
export async function login(
  page: Page,
  role: WorkbenchRole = 'admin',
  {
    fresh = true,
    path = '/staff',
    awaitBoot = false,
    dailyNotice = false,
    beforeSubmit
  }: {
    fresh?: boolean;
    path?: string;
    awaitBoot?: boolean;
    dailyNotice?: boolean;
    beforeSubmit?: () => Promise<void>;
  } = {}
): Promise<void> {
  if (!dailyNotice) await suppressDailyNotice(page);
  await page.goto(path);
  if (fresh) {
    // 每支測試的 context 本來就是空的；只有真的有殘留（例如 addInitScript 寫入）
    // 才清掉並重載。開機尚未結束就 reload，WebKit 會報 internal error。
    const dirty = await page.evaluate(() => window.localStorage.length > 0);
    if (dirty) {
      await page.evaluate(() => window.localStorage.clear());
      await page.reload();
    }
  }
  if (fresh && awaitBoot)
    await expect(page.locator('#login-account')).toBeFocused();
  await page.locator('#login-account').fill(role);
  await page.locator('#login-password').fill(PASSWORDS[role]);
  await beforeSubmit?.();
  await page.locator('#login-view button[type="submit"]').click();
  await expect(page.locator('#login-view')).toBeHidden();
}

/** Resolve once the page has not scrolled for three animation frames. */
export async function waitForScrollIdle(page: Page): Promise<void> {
  await page.waitForFunction(
    () =>
      new Promise<boolean>((resolve) => {
        let last = window.scrollY;
        let still = 0;
        const tick = () => {
          still = window.scrollY === last ? still + 1 : 0;
          last = window.scrollY;
          if (still >= 3) resolve(true);
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      })
  );
}

/**
 * 建立一筆預約，走與操作者相同的表單流程。
 *
 * 送出成功後留在同一頁，寫「約好了，…」；這裡接著按「看這一筆」，回來時停在「找預約」，
 * 那一筆已經打開。
 */
export async function createBooking(
  page: Page,
  {
    name = '測試患者甲',
    phone = '0912345678',
    birth = { month: '05', day: '20' },
    nationality = 'domestic',
    lastSlot = false,
    stay = false
  }: {
    name?: string;
    phone?: string;
    birth?: { month: string; day: string };
    nationality?: 'domestic' | 'foreign';
    /** 改選可約範圍最後一天的最後一個時段（F-W12-39）。 */
    lastSlot?: boolean;
    /** 停在建好的結果，不按「看這一筆」。 */
    stay?: boolean;
  } = {}
): Promise<void> {
  await page.goto('/staff#booking-section');
  // Boot ends with a status message, and the frame after it focuses the
  // section heading for the hash (applyWorkspacePanel). Playwright's fill
  // focuses the field and inserts the text in a second step, so a focus move
  // in between drops the text: WebKit CI lost the name this way, then the
  // native `required` check blocked the submit (workbench-lifecycle:551 on
  // 2026-12-02). Wait for boot, then for that frame and its scroll.
  await expect(page.locator('#status')).not.toHaveText('正在載入工作臺…');
  await waitForScrollIdle(page);
  await page.locator('#booking-name').fill(name);
  await page.locator('#booking-phone').fill(phone);
  // BOOKING-MINIMIZATION-2026-09-22：生日只收月日，國籍本國／外國。
  await page.locator('#booking-birth-month').fill(birth.month);
  await page.locator('#booking-birth-day').fill(birth.day);
  await page.locator(`#booking-nationality [value="${nationality}"]`).check();
  await page.locator('#booking-notice-channel [value="front_desk"]').check();
  await page.locator('#booking-kind [value="initial"]').check();
  // 療程自 2026-07-27 起是可複選（W5），而且**至少要一項**。先前是 `<select>`，
  // 永遠有一個預設值，所以這個 helper 從來不必碰它。
  await page.locator('#booking-items [data-booking-item]').first().check();
  if (lastSlot) await chooseLastCalendarSlot(page.locator('#slots'));
  else await chooseCalendarSlot(page.locator('#slots'));
  const submit = page.locator('#booking-form button[type="submit"]');
  // Selecting a slot starts the app's own smooth scroll. If it is still in
  // flight, WebKit keeps moving the page after our instant scroll, so the
  // click lands beside the button and the booking is never submitted. Wait
  // for that scroll to finish, then bring the button into view and click it
  // with a real, actionability-checked click (not force or dispatch).
  await waitForScrollIdle(page);
  // WebKit 對同一個網址的 goto 偶爾整頁重載，開機收尾前填進的姓名會不見（W2 第二輪
  // CI 1/279：送出時只缺姓名）。送出前確認文字欄位還在，不在就再填一次；只補測試的
  // 時序，產品的檢查照樣會擋下真的漏填。
  for (const [selector, value] of [
    ['#booking-name', name],
    ['#booking-phone', phone],
    ['#booking-birth-month', birth.month],
    ['#booking-birth-day', birth.day]
  ] as const) {
    const field = page.locator(selector);
    if ((await field.inputValue()) !== value) await field.fill(value);
  }
  await submit.evaluate((element) =>
    element.scrollIntoView({ block: 'center', behavior: 'instant' })
  );
  await waitForScrollIdle(page);
  await submit.click();
  // 畫面不能出現亂碼編號（預約 id、hash）。
  await expect(page.locator('#booking-done')).not.toHaveText(
    /[0-9a-f]{32}|appointment_/
  );
  if (!stay) await openBooked(page, name);
}

/**
 * 開頁以前就放好：管理者已登入、有一筆一般姓名的預約，內容和 `login` 加 `createBooking` 做出來
 * 的一樣（少了稽核與待送的紀錄）。那兩段畫面在 CI 慢的 WebKit 上要六秒，不是在驗它們的測試用
 * 這個。`edit` 可以再改，例如改成看診完成。之後重新載入，沿用頁面自己存的。
 *
 * 時段取第一個初診的，門診日下午跑測試時可能已經過了；真的走畫面時選不到這種時段。
 */
export async function seedBooked(
  page: Page,
  edit: (state: Record<string, any>) => void = () => {}
): Promise<void> {
  const state: Record<string, any> = initialState();
  const slot = state['slots'].find(
    ({ kind }: { kind: string }) => kind === 'initial'
  );
  const at = new Date().toISOString();
  const [id, patientId] = ['appointment_001', 'patient_001'];
  slot.reservationId = id;
  state['workspace'].authenticated = true;
  Object.assign(state, {
    sequence: 2,
    patientSequence: 2,
    patients: [
      {
        id: patientId,
        name: '測試患者甲',
        phone: '0912345678',
        birthDate: '--05-20',
        nationality: 'domestic',
        createdAt: at
      }
    ],
    appointments: [
      {
        id,
        slotId: slot.id,
        startsAt: slot.startsAt,
        patientId,
        bookingKind: 'initial',
        itemIds: ['procedure_septum'],
        itemLabel: '鼻中膈彎曲',
        noteTags: [],
        noteText: '',
        intakeNationality: 'domestic',
        status: 'confirmed',
        createdAt: at,
        updatedAt: at
      }
    ]
  });
  edit(state);
  await suppressDailyNotice(page);
  await page.addInitScript(
    ([key, value]) => {
      if (window.localStorage.getItem(key) === null)
        window.localStorage.setItem(key, value);
    },
    [STORAGE_KEY, JSON.stringify(state)] as const
  );
}

/** 建立預約送出之後：等結果出現，按「看這一筆」到「找預約」。 */
export async function openBooked(page: Page, name = ''): Promise<void> {
  const done = page.locator('#booking-done');
  await expect(done).toContainText('約好了，');
  await expect(done).toContainText(name);
  await done.getByRole('button', { name: '看這一筆' }).click();
  await expect(page.locator('#appointments-section')).toBeVisible();
  // 那一筆會自己打開；等它開好，後面的點擊才不會把它收起來。
  await expect(page.locator('#appointments .appt-row.is-open')).toBeVisible();
}

/** 合成狀態在瀏覽器裡的鍵。改版時 state-schema.js 與這裡要一起改。 */
export const STORAGE_KEY = 'beauessence_synthetic_online_preview_v7';

/**
 * 換一個角色登入，**保留目前的合成狀態**。
 *
 * 直接把 `authenticated` 設回 false 再重載，而不是按 `#logout`：登出按鈕在窄
 * 視窗下會被摺進工作臺設定裡，用它當步驟會讓測試在某些斷點下無故逾時（登入
 * 訊號當初就是為此收斂的）。換角色是**測試的前置動作**、不是被驗證的行為，
 * 所以取最不易碎的做法；登出本身另有測試。
 */
export async function switchRole(
  page: Page,
  role: WorkbenchRole
): Promise<void> {
  await page.evaluate((key) => {
    const raw = window.localStorage.getItem(key);
    if (raw === null) return;
    const state = JSON.parse(raw);
    state.workspace.authenticated = false;
    window.localStorage.setItem(key, JSON.stringify(state));
  }, STORAGE_KEY);
  await page.reload();
  await login(page, role, { fresh: false });
}

/**
 * 換到某個工作區面板（網址井號），並等它顯示。工作臺一次只畫一個面板，
 * 所以要看另一頁的內容，先用這個換過去。
 *
 * `styled: false`：測試故意讓那一頁載不到或載得慢時用，不等它的樣式。
 */
export async function showPanel(
  page: Page,
  panelId: string,
  { styled = true } = {}
): Promise<void> {
  await page.evaluate((id) => {
    window.location.hash = id;
  }, panelId);
  await expect(page.locator(`#${panelId}`)).toBeVisible();
  if (styled) await panelStyled(page, panelId);
}

const PANEL_STYLES: Record<string, string> = {
  overview: 'workbench-daily',
  'appointments-section': 'workbench-daily',
  'week-section': 'workbench-week',
  'follow-up-section': 'workbench-followup',
  'booking-section': 'workbench-booking',
  'schedule-section': 'workbench-settings',
  'accounts-section': 'workbench-settings',
  'communications-section': 'workbench-settings',
  'audit-section': 'workbench-settings'
};

/**
 * 每一頁第一次打開才下載自己的樣式，到了才畫清單。那之前頁面已經看得到，量到的是空的、
 * 或還會移動的版面；慢的機器上 `showPanel` 之後馬上量就會紅。所以等它生效：先掛上的
 * 樣式是 `not all`（modules/press.js），打開之後才算。
 */
export async function panelStyled(page: Page, panelId: string): Promise<void> {
  const name = PANEL_STYLES[panelId];
  if (name === undefined) return;
  await expect
    .poll(
      () =>
        page
          .locator(`link[rel="stylesheet"][href*="${name}"]`)
          .evaluateAll((links) =>
            links.some((link) => {
              const { sheet } = link as HTMLLinkElement;
              return sheet !== null && sheet.media.mediaText !== 'not all';
            })
          ),
      { message: `${panelId} 的樣式`, intervals: [20, 50, 100] }
    )
    .toBe(true);
}

/** 展開一個 <details>。工作臺把多數工作區收在裡面，測試要先打開才看得到內容。 */
export async function openDisclosure(
  page: Page,
  selector: string
): Promise<void> {
  await page.locator(selector).evaluate((element) => {
    (element as HTMLDetailsElement).open = true;
  });
}

/**
 * 切到「全部狀態」。
 *
 * `createBooking` 選的是第一個可預約時段，而診所週日至週二休診——所以那一筆
 * 多半不落在今天，預設的「當日」篩選看不到它。（2026-07-27 之前的理由是合成
 * 資料固定在 2030 年；視窗改成從今天起算之後，理由換了，結論一樣。）
 */
export async function showAllAppointments(page: Page): Promise<void> {
  await page.locator('#appointment-status-filter').selectOption('all');
}

/**
 * 把頁面時鐘撥到 `time`，再換一次狀態篩選、換回原值，讓清單用新的時間重畫。
 * 注意：這會裝上 Playwright 的假時鐘，之後 `performance.getEntriesByType` 一律回
 * 空陣列；要找打包後的模組網址，改看 `link[rel="modulepreload"]`。
 * 到診、爽約還沒到時間時是 aria-disabled（VISIT-TRANSITION-TIMING-2026-12-02），
 * 工作臺每分鐘才重新判斷一次；不重畫的話 Playwright 會一直等那顆按鈕變成可按。
 */
export async function setWorkbenchTime(
  page: Page,
  time: number
): Promise<void> {
  await page.clock.setSystemTime(time);
  const filter = page.locator('#appointment-status-filter');
  // 清單不在目前的面板時不必重畫：切到「找預約」時本來就畫最新的。
  if (!(await filter.isVisible())) return;
  const current = await filter.inputValue();
  await filter.selectOption(current === 'all' ? 'active' : 'all');
  await filter.selectOption(current);
}

/**
 * 合成預約都排在未來，到診、爽約要先把時鐘撥到這幾筆裡最晚的開始時間後一分鐘；
 * 處置完用 `travelBackToNow` 撥回來，其餘步驟照真實時間走。
 */
export async function travelPastAppointmentStart(
  page: Page,
  cards: Locator
): Promise<void> {
  const ids = await cards.evaluateAll((rows) =>
    rows.map((row) => row.getAttribute('data-appointment-card'))
  );
  const latest = await page.evaluate(
    ({ key, wanted }) => {
      const state = JSON.parse(window.localStorage.getItem(key) ?? 'null') as {
        appointments: { id: string; startsAt: string }[];
      } | null;
      return Math.max(
        ...(state?.appointments ?? [])
          .filter((item) => wanted.includes(item.id))
          .map((item) => Date.parse(item.startsAt))
      );
    },
    { key: STORAGE_KEY, wanted: ids }
  );
  if (!Number.isFinite(latest))
    throw new Error('找不到這幾筆合成預約的開始時間。');
  await setWorkbenchTime(page, latest + 60_000);
}

export async function travelBackToNow(page: Page): Promise<void> {
  await setWorkbenchTime(page, Date.now());
}

/**
 * 展開一列預約的詳細卡片（已展開就不動）。找預約的列只有「打開」；
 * 到診、完成、改期、取消等動作都在卡片裡。
 */
export async function openCard(card: Locator): Promise<void> {
  if ((await card.getAttribute('class'))?.includes('is-open')) return;
  await card.locator('[data-appointment-open]').first().click();
  await expect(card).toHaveClass(/is-open/);
  // 打開時會捲到這一筆：停下來再量位置、再按下一顆。
  await waitForScrollIdle(card.page());
}

/** 展開卡片裡的「更多」（刪除收在這裡；已展開就不動）。 */
export async function openCardMore(card: Locator): Promise<void> {
  const more = card.locator('[data-card-more]');
  if ((await more.getAttribute('open')) !== null) return;
  await more.locator('summary').click();
  await expect(more).toHaveAttribute('open', '');
}

/** 展開卡片裡的「更多」，按「刪除紀錄」。 */
export async function clickDelete(card: Locator): Promise<void> {
  await openCardMore(card);
  await card.locator('[data-appointment-action="delete"]').click();
}

/** 今天頁：把「已結束 N 位」打開（已展開就不動）。 */
export async function openEnded(page: Page): Promise<void> {
  const ended = page.locator('#today-list [data-ended]');
  if ((await ended.getAttribute('open')) !== null) return;
  await ended.locator('summary').click();
  await expect(ended).toHaveAttribute('open', '');
}

/** 改期、取消都要先選「是誰要改的」；預設選客人要改的。 */
export async function chooseWho(
  scope: Locator,
  who: 'patient' | 'clinic' = 'patient'
): Promise<void> {
  await scope
    .locator(`input[name$="hangeRequestedBy"][value="${who}"]`)
    .check();
}

/** 展開卡片、打開改期面板，回傳改期表單。 */
export async function openRescheduleFromCard(
  page: Page,
  card: Locator
): Promise<Locator> {
  await openCard(card);
  await card.locator('[data-card-reschedule]').click();
  const form = card.locator('form[data-reschedule-form]');
  await expect(form).toBeVisible();
  return form;
}

/** 櫃台把已確認預約記成到診。到診不是完成看診。 */
export async function markVisitArrived(
  page: Page,
  card = page.locator('[data-appointment-card]').first()
): Promise<void> {
  // 截圖測試用固定日期：撥回原本那個時間，不是真實的現在，預約才不會變成過去的。
  const before = await page.evaluate(() => Date.now());
  await travelPastAppointmentStart(page, card);
  await openCard(card);
  await card.locator('[data-appointment-action="arrive"]').first().click();
  await page.locator('.confirm-dialog button.button-primary').click();
  await expect(page.locator('#status')).toContainText('已記錄到診');
  await setWorkbenchTime(page, before);
}

/** 櫃台把已到診預約記成完成看診。必須先經過 arrived。 */
export async function markVisitCompleted(
  page: Page,
  card = page.locator('[data-appointment-card]').first()
): Promise<void> {
  await openCard(card);
  await card.locator('[data-appointment-action="complete"]').first().click();
  await page.locator('.confirm-dialog button.button-primary').click();
  await expect(page.locator('#status')).toContainText('看診已完成');
}

/** 已確認 → 到診 → 完成看診。 */
export async function finishVisit(
  page: Page,
  card = page.locator('[data-appointment-card]').first()
): Promise<void> {
  await markVisitArrived(page, card);
  await markVisitCompleted(page, card);
}

/**
 * 在選時段月曆（`#slots` 或改期表單）裡選一個時段，回傳選到的 slotId。
 *
 * 月曆先選日期、再選當天時段：不指定 slotId 時選第一個有時段的日子的第一個
 * 時段（與舊清單的「第一個可選時段」同一個意思）；指定時逐日、逐月找到它。
 */
export async function chooseCalendarSlot(
  scope: Locator,
  slotId?: string
): Promise<string> {
  const openDays = scope.locator('[data-slot-day]:not(.is-empty)');
  const next = scope.locator('[data-sc-step="1"]');
  const chip = slotId
    ? scope.locator(`[data-select-slot="${slotId}"]`)
    : scope.locator('[data-select-slot]').first();
  await expect(scope.locator('[data-sc-month]')).toBeVisible();
  for (;;) {
    for (let index = 0; index < (await openDays.count()); index += 1) {
      await openDays.nth(index).click();
      if ((await chip.count()) > 0) {
        const id = (await chip.getAttribute('data-select-slot')) as string;
        await chip.click();
        return id;
      }
    }
    if ((await next.getAttribute('aria-disabled')) === 'true')
      throw new Error(`月曆裡找不到時段 ${slotId ?? ''}`);
    await next.click();
  }
}

/** 選月曆裡最後一個月最後一個有時段的日子的最後一個時段，回傳 slotId。 */
export async function chooseLastCalendarSlot(scope: Locator): Promise<string> {
  const month = scope.locator('[data-sc-month]');
  await expect(month).toBeVisible();
  await month.selectOption({
    index: (await month.locator('option').count()) - 1
  });
  await scope.locator('[data-slot-day]:not(.is-empty)').last().click();
  const chip = scope.locator('[data-select-slot]').last();
  const id = (await chip.getAttribute('data-select-slot')) as string;
  await chip.click();
  return id;
}

/** 打開工作臺某一筆預約的改期表單。 */
export async function openStaffRescheduleForm(page: Page): Promise<void> {
  await login(page);
  await createBooking(page);
  await showAllAppointments(page);
  const appointmentId = await page.evaluate((key) => {
    const state = JSON.parse(window.localStorage.getItem(key) ?? 'null');
    return state.appointments.at(-1).id as string;
  }, STORAGE_KEY);
  const card = page.locator(`[data-appointment-card="${appointmentId}"]`);
  await openCard(card);
  await card.locator('[data-card-reschedule]').click();
  const form = page.locator(`[data-reschedule-form="${appointmentId}"]`);
  await expect(form).toBeVisible();
  // 月曆在打開表單時才載入。
  await expect(form.locator('[data-sc-month]')).toBeVisible();
}

/**
 * 把已建立的第一筆預約複製成一組確定性的合成清單。
 *
 * 這是分頁／週曆定位的測試前置資料，不繞過任何被驗證的 UI 行為：先用
 * `createBooking` 產生完整合法欄位，再只在 localStorage 擴充筆數。每筆相隔
 * 15 分鐘，25 筆仍落在同一個工作日，週檢視可直接點第二頁的目標事件。
 *
 * **錨定在「最早時段」那一天，不是預約自己那一天。** 週檢視顯示哪一週，是由
 * `renderWeek()` 取「預約與時段中最早的那一筆」決定的；而 `createBooking` 點的
 * 是「現在之後的第一個可選時段」。營業時間結束後，今天已無可選時段，預約會落到
 * 下一個門診日——可能已經不在被渲染的那一週裡，於是整組日曆測試在打烊後全部
 * 失敗（2026-08-01 週六 18:32 的 CI 即為此紅燈，而同日 14:54 是綠的）。
 * 錨定到最早時段那一天可消除這個時鐘相依：那一天依定義必然落在被渲染的週內。
 */
export async function seedAppointmentCopies(
  page: Page,
  count = 25
): Promise<string[]> {
  const ids = await page.evaluate(
    ({ key, total }) => {
      const raw = window.localStorage.getItem(key);
      if (raw === null) throw new Error('找不到合成工作臺狀態');
      const state = JSON.parse(raw);
      const source = state.appointments[0];
      if (source === undefined) throw new Error('請先建立一筆預約');
      const earliestSlot = [...state.slots].sort((left, right) =>
        String(left.startsAt).localeCompare(String(right.startsAt))
      )[0];
      if (earliestSlot === undefined) throw new Error('合成狀態沒有任何時段');
      // 以台北時區取該時段的日期；`startsAt` 是 UTC，直接 slice 會在跨日時取錯。
      const anchorDay = new Date(
        Date.parse(earliestSlot.startsAt) + 8 * 60 * 60_000
      )
        .toISOString()
        .slice(0, 10);
      // 固定從該門診日 10:00 起排；若沿用「現在之後的第一個時段」，下午執行
      // 測試時第 25 筆可能超出週曆 21:00 的顯示範圍。
      const start = Date.parse(`${anchorDay}T10:00:00+08:00`);
      const nextIds = Array.from(
        { length: total },
        (_, index) =>
          `appointment_pagination_${String(index + 1).padStart(3, '0')}`
      );
      state.appointments = nextIds.map((id, index) => ({
        ...source,
        id,
        slotId: `slot_pagination_${String(index + 1).padStart(3, '0')}`,
        startsAt: new Date(start + index * 15 * 60_000).toISOString()
      }));
      state.sequence = Math.max(state.sequence ?? 1, total + 1);
      window.localStorage.setItem(key, JSON.stringify(state));
      return nextIds;
    },
    { key: STORAGE_KEY, total: count }
  );
  await page.reload();
  await expect(page.locator('#login-view')).toBeHidden();
  return ids;
}
