import AxeBuilder from '@axe-core/playwright';

import { initialState } from '../../apps/web/public/modules/state-schema.js';
import { hold } from './support/hold.js';
import { expect, test } from './support/test';
import { inkOf, setTheme } from './support/ink.js';
import { splitWords, textLines } from './support/line-breaks.js';
import { paintedContrasts } from './support/painted-contrast.js';
import { expectSpokenAsShown } from './support/spoken-names.js';
import { click, press, tick, type Tap } from './support/tap.js';
import { doubleText, settle } from './support/text-size.js';
import { suppressDailyNotice } from './support/workbench.js';

// CALENDAR-UNKNOWN-STEPS-2026-12-26：日曆審核「這個事件要看一下」的步驟單。
// 合成資料；每一條路由都是假的。這裡是正式環境的樣子：讀不到測試客人名單（503）。

type Page = import('@playwright/test').Page;
type Route = import('@playwright/test').Route;
type Locator = import('@playwright/test').Locator;
type Json = Record<string, unknown>;

const REVIEW = '/staff?calendarPilot=1&internalTestBooking=1';
const START = '2030-09-04T06:00:00.000Z';
const END = '2030-09-04T06:30:00.000Z';
const ID = 'cand_unknown_001';
const NAME = '合成患者甲';
const PHONE = '0912345678';
const STEP_1 = '到工作臺建立預約';
const STEP_2 = '不採用這筆事件';
const STEP_3 = '刪掉 Google 日曆那一格';
const REMIND = '記得到 Google 日曆刪掉原本那一格';

/** 伺服器自己擋下來的，請求還沒開始做。 */
const TOO_FAST = { status: 429, json: { error: { code: 'RATE_LIMITED' } } };

const unknown = (extra: Json = {}): Json => ({
  candidateId: ID,
  kind: 'invalid_format',
  status: 'pending',
  displayLabel: '格式需修正',
  sourceVersion: 1,
  expectedVersion: 3,
  validationErrors: ['title_format_invalid'],
  createdAt: '2030-09-01T00:00:00.000Z',
  appointmentId: null,
  startsAt: START,
  endsAt: END,
  before: null,
  ...extra
});
const busy = (id: string, day: number): Json => ({
  ...unknown(),
  candidateId: id,
  kind: 'create_block',
  displayLabel: '忙碌：會議',
  validationErrors: [],
  startsAt: `2030-09-0${day}T01:00:00.000Z`,
  endsAt: `2030-09-0${day}T02:00:00.000Z`
});

/** 日曆審核與工作臺，同一位登入的員工。 */
async function open(
  page: Page,
  options: {
    candidates?: Json[];
    blocks?: Json[] | null;
    patients?: boolean;
    role?: string;
    /** 回答決定（reject／correct）；回傳 true 表示已經回答。 */
    decide?: (count: number, route: Route) => Promise<boolean>;
    booking?: (count: number, route: Route) => Promise<boolean>;
  } = {}
) {
  const role = options.role ?? 'front_desk';
  const state = {
    candidates: options.candidates ?? [
      busy('cand_before', 3),
      unknown(),
      busy('cand_after', 5)
    ],
    decisions: [] as { path: string; body: Json }[],
    bookings: [] as Json[]
  };
  await suppressDailyNotice(page);
  await page.addInitScript((value) => {
    if (sessionStorage.getItem('e2eSeeded')) return;
    sessionStorage.setItem('e2eSeeded', '1');
    sessionStorage.setItem('calPilotCsrf', 'csrf_test_token');
    sessionStorage.setItem('calPilotRole', value);
  }, role);
  await page.route('**/v1/**', async (route) => {
    const request = route.request();
    const { pathname: path, searchParams } = new URL(request.url());
    const json = (body: unknown) => route.fulfill({ json: body });
    if (path === '/v1/calendar-session/me')
      return json({ actorId: 'opaque_server_staff', actorRole: role });
    if (path === '/v1/calendar-session/client-config')
      return json({
        apiKey: 'test-api-key',
        authDomain: 'example.invalid',
        projectId: 'test-project',
        appId: 'test-app-id'
      });
    if (path === '/v1/calendar-session' && request.method() === 'DELETE')
      return json({ signedOut: true });
    if (path === '/v1/calendar/status')
      return json({
        health: 'healthy',
        activeSource: null,
        lastSuccessfulSyncAt: new Date().toISOString(),
        nextScheduledSyncAt: null,
        pendingCandidateCount: state.candidates.length,
        conflictCount: 0,
        expiresAt: '2030-09-30T00:00:00.000Z'
      });
    if (path === '/v1/calendar/candidates') return json(state.candidates);
    if (path === '/v1/calendar/availability')
      return options.blocks === null
        ? route.fulfill({ status: 503, json: {} })
        : json({
            generatedAt: '2030-09-01T00:00:00.000Z',
            sourceVersion: 1,
            blocks: options.blocks ?? []
          });
    if (path === '/v1/calendar/synthetic-patients')
      return options.patients === true
        ? json([{ patientCode: 'A17' }])
        : route.fulfill({ status: 503, json: {} });
    if (/calendar-(takeover-notices|delivery-failures)$/.test(path))
      return json({ items: [], truncated: false });
    const decision = /^\/v1\/calendar\/candidates\/([^/]+)\/[a-z]+$/.exec(path);
    if (decision !== null) {
      state.decisions.push({ path, body: request.postDataJSON() as Json });
      if (await options.decide?.(state.decisions.length, route)) return;
      state.candidates = state.candidates.filter(
        (item) => item['candidateId'] !== decision[1]
      );
      return json({ candidate: {}, projection: null });
    }
    if (path === '/v1/slots')
      return json({
        slots: ['06:00', '07:00'].map((at, index) => ({
          slotId: `slot_${index}`,
          kind: 'initial',
          startsAt: `2030-09-04T${at}:00.000Z`,
          available: true
        }))
      });
    if (path === '/v1/schedule')
      return json({
        publishedVersion: 1,
        publishedAt: '2030-01-01T00:00:00.000Z',
        schedule: initialState().schedule
      });
    if (path === '/v1/bookings' && request.method() === 'GET')
      return json({ appointments: [], range: searchParams.get('range') });
    if (path === '/v1/bookings') {
      state.bookings.push(request.postDataJSON() as Json);
      if (await options.booking?.(state.bookings.length, route)) return;
      return route.fulfill({
        status: 201,
        json: {
          appointmentId: 'appointment_steps_001',
          status: 'confirmed',
          startsAt: START,
          endsAt: END
        }
      });
    }
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto(REVIEW);
  await expect(card(page)).toBeVisible();
  return state;
}

const card = (page: Page) =>
  page.locator(`[data-candidates] > li[data-candidate-id="${ID}"]`);
const row = (page: Page, name: string) =>
  card(page).getByRole('button', { name });
const sheet = (page: Page, name: string) => page.getByRole('dialog', { name });
const guest = (page: Page) => sheet(page, '客人預約');
const now = (page: Page) => page.locator('dialog [aria-current="step"]');
const reminder = (page: Page) =>
  page.locator(`[data-candidates] > [data-remind="${ID}"]`);
const opacity = (button: Locator) =>
  button.evaluate((node) => Number(getComputedStyle(node).opacity));
/** 「看 Google 上的標題」：開那一天的 Google 日曆，網址只有日期。 */
async function expectTitleLink(area: Locator) {
  const link = area.getByRole('link');
  await expect(link).toHaveText('看 Google 上的標題');
  await expect(link).toHaveAttribute(
    'href',
    'https://calendar.google.com/calendar/r/day/2030/9/4'
  );
  await expect(link).toHaveAttribute('target', '_blank');
  await expect(link).toHaveAttribute('rel', /noopener/u);
  const box = (await link.boundingBox())!;
  expect(box.height).toBeGreaterThanOrEqual(44);
  await expect(link).not.toHaveAttribute('title');
}
const stored = (page: Page) =>
  page.evaluate(() => JSON.stringify([{ ...sessionStorage }, location.href]));

async function toWorkbench(page: Page, tap: Tap = click) {
  await tap(row(page, '客人預約'));
  await tap(guest(page).getByRole('button', { name: '去建立預約' }));
  await expect(page.locator('#booking-section')).toBeVisible();
  await expect(page.locator('#booking-suggestion')).toBeVisible();
}

async function fillAndBook(page: Page, tap: Tap = click) {
  await page.locator('#booking-name').fill(NAME);
  await page.locator('#booking-phone').fill(PHONE);
  await page.locator('#booking-birth-month').fill('3');
  await page.locator('#booking-birth-day').fill('8');
  for (const box of [
    '#booking-nationality [value="domestic"]',
    '#booking-items [data-booking-item="service_snoring"]',
    '#booking-notice-channel [value="front_desk"]'
  ])
    await tick(page.locator(box), tap);
  await tap(page.locator('#booking-form button[type="submit"]'));
}

/** 三步裡的第 2 步：預約已經在別的地方建好。 */
async function toStepTwo(page: Page) {
  await row(page, '客人預約').click();
  await guest(page).getByRole('button', { name: '已經建好了' }).click();
  await expect(now(page)).toContainText(STEP_2);
}

/** 打開「忙碌」的步驟單，選「會議」送出。準備步驟用；真的用滑鼠點的測試自己寫。 */
async function setBusy(page: Page) {
  await press(row(page, '忙碌'));
  const dialog = sheet(page, '忙碌');
  await press(dialog.getByText('會議', { exact: true }));
  await press(dialog.getByRole('button', { name: '設成忙碌時段' }));
  return dialog;
}

test.describe('這個事件要看一下：卡片', () => {
  test('寫一句原因、時間、看標題的按鈕與三列選項，不再列一長串說明', async ({
    page
  }) => {
    await open(page);
    const item = card(page);
    await expect(item.locator('.cp-headline')).toHaveText('這個事件要看一下');
    await expect(item.locator('.cp-detail')).toHaveText(
      '系統看不懂這個標題。先看 Google 上寫什麼，再選下面一項。'
    );
    await expect(item.locator('.cp-diff')).toContainText('14:00');
    // 只有 Google 有這一筆：報讀不說「兩邊不同」。
    await expect(item.locator('.cp-diff dt')).toHaveText('時間');
    const look = item.getByRole('link', { name: '看 Google 上的標題' });
    await expect(look).toHaveAttribute(
      'href',
      'https://calendar.google.com/calendar/r/day/2030/9/4'
    );
    await expect(look).toHaveAttribute('target', '_blank');
    await expect(
      item.getByRole('heading', { name: '這是什麼？' })
    ).toBeVisible();
    await expect(item.getByRole('button')).toHaveText([
      '客人預約到工作臺建立，分三步',
      '忙碌這段時間不給客人約',
      '都不是從清單拿掉'
    ]);

    await expect(item).not.toContainText('不採用這筆事件');
    // 原標題可能有個資：伺服器沒有給，畫面也不說。
    await expect(item).not.toContainText('格式需修正');
  });

  // 圖示以前借工作臺選單裡的：櫃台看不到「營業時間」，那一格拿掉後，重畫的卡片就變成禁止符號。
  test('三列各有自己的圖示，清單重讀後也一樣', async ({ page }) => {
    await open(page);
    const icons = async () => {
      const all = card(page).locator('[data-ask] > svg:first-child');
      await expect(all).toHaveCount(3);
      return all.evaluateAll((nodes) => nodes.map((one) => one.innerHTML));
    };
    const before = await icons();
    expect(new Set(before).size).toBe(3);
    await page.evaluate(() => {
      for (const node of document.querySelectorAll('[data-icon]'))
        if (!node.closest('.cp-shell')) node.remove();
    });
    await page.locator('[data-refresh]').click();
    await expect(page.getByRole('status')).toContainText('已讀取最新的清單');
    expect(await icons()).toEqual(before);
    await expect(
      card(page).locator('[data-ask] > svg:last-child path')
    ).toHaveCount(3);
  });

  test('沒有建立預約權限的角色看不到「客人預約」', async ({ page }) => {
    await open(page, { role: 'consultant' });
    await expect(card(page).locator('[data-ask]')).toHaveCount(2);
    await expect(row(page, '客人預約')).toHaveCount(0);
    await expect(row(page, '忙碌')).toBeVisible();
  });
});

test.describe('客人預約：三步', () => {
  test('只有目前這一步的標題最醒目：做完的和還沒輪到的是灰字，三個主題都一樣', async ({
    page
  }) => {
    await open(page);
    await toStepTwo(page);
    const titles = guest(page).locator('.cp-step-list h3');
    await expect(titles).toHaveCount(3);
    for (const theme of ['light', 'dark', 'warm']) {
      await setTheme(page, theme);
      const [done, current, later] = await Promise.all(
        [0, 1, 2].map((at) => inkOf(titles.nth(at)))
      );
      expect({ theme, done, current, later }).toEqual({
        theme,
        done: '--ink-muted',
        current: theme === 'warm' ? '--ink' : '漸層',
        later: '--ink-muted'
      });
    }
  });

  test('建立預約、不採用、刪掉 Google 那一格，一次只出現目前那一步的按鈕', async ({
    page
  }) => {
    const state = await open(page);
    await row(page, '客人預約').click();
    const dialog = guest(page);
    await expect(dialog).toContainText('9月4日（三）');
    await expect(dialog.getByRole('listitem')).toHaveCount(3);
    await expect(now(page)).toContainText('時間會先帶好，補上客人資料就行。');
    await expect(dialog.getByRole('button')).toHaveText([
      '關閉',
      '已經建好了',
      '去建立預約'
    ]);
    await expectTitleLink(dialog);
    await dialog.getByRole('button', { name: '去建立預約' }).click();

    // 工作臺：只帶時間，客人資料空著等人填。
    await expect(page.locator('#booking-suggestion-label')).toContainText(
      '來自 Google 日曆：2030年9月4日（三）14:00。'
    );
    await expect(page.locator('#booking-slot-hint')).not.toContainText('時間');
    // 說明叫人看 Google 上的標題，旁邊就有一顆按得到的。
    await expectTitleLink(page.locator('#booking-suggestion'));
    await expect(page.locator('#booking-name')).toBeVisible();
    await expect(page.locator('#booking-name')).toHaveValue('');
    expect(await stored(page)).not.toContain('2030-09-04');
    await fillAndBook(page);
    await expect.poll(() => state.bookings.length).toBe(1);
    // 和一般的「建立預約」一模一樣的內容：不走接手，也不多帶候選編號。
    const [body] = state.bookings;
    expect(body).toMatchObject({ slotId: 'slot_0', bookingKind: 'initial' });
    expect(JSON.stringify(body)).not.toContain(ID);
    expect(body).not.toHaveProperty('calendarCandidateId');
    expect(body).not.toHaveProperty('onBehalfPatientId');

    // 建好自動回來，停在第 2 步；第 1 步打勾，還沒有送出任何決定。
    await expect(now(page)).toContainText(STEP_2);
    await expect(dialog.getByRole('listitem').first()).toContainText('已完成');
    await expect(dialog.getByRole('button')).toHaveText([
      '關閉',
      '不採用這筆事件'
    ]);
    expect(state.decisions).toEqual([]);
    // 為什麼要按、什麼時候不要按、按了不能復原。
    await expect(now(page)).toContainText('從待確認清單拿掉');
    await expect(now(page)).toContainText('不影響剛建好的預約');
    await expect(now(page)).toContainText('還沒建好預約的先不要按');
    await expect(dialog.getByText('送出後無法復原')).toBeInViewport({
      ratio: 1
    });
    for (const secret of [NAME, PHONE])
      expect(await stored(page)).not.toContain(secret);

    // 直接送出，不再跳一次確認框；走原本的決定路徑與識別碼。
    await dialog.getByRole('button', { name: '不採用這筆事件' }).click();
    await expect(now(page)).toContainText(STEP_3);
    expect(state.decisions).toHaveLength(1);
    expect(state.decisions[0]?.path).toBe(
      `/v1/calendar/candidates/${ID}/reject`
    );
    expect(state.decisions[0]?.body).toEqual({
      idempotencyKey: expect.any(String),
      expectedVersion: 3
    });
    await expect(now(page)).toContainText(
      '刪掉 Google 日曆上舊的那一格，避免重複。'
    );
    await expect(card(page)).toHaveCount(0);
    await expect(
      dialog.getByRole('link', { name: '去 Google 日曆刪' })
    ).toHaveAttribute(
      'href',
      'https://calendar.google.com/calendar/r/day/2030/9/4'
    );
    await dialog.getByRole('button', { name: '刪好了' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(reminder(page)).toHaveCount(0);
    expect(await stored(page)).not.toContain(ID);
    // 焦點到接下來的那一張，不掉回頁面最上面。
    await expect(
      page.locator('[data-candidate-id="cand_after"] .cp-headline')
    ).toBeFocused();
  });

  test('「已經建好了」只往下走，不送出任何決定；關掉重開可以改', async ({
    page
  }) => {
    const state = await open(page);
    await toStepTwo(page);
    expect(state.decisions).toEqual([]);
    await guest(page).getByRole('button', { name: '關閉' }).click();
    await row(page, '客人預約').click();
    await expect(now(page)).toContainText(STEP_1);
    expect(state.decisions).toEqual([]);
  });

  test('「都不是」送出中：送出的和「先不要」一起變淡，都按不動；「關閉」照樣能按', async ({
    page
  }) => {
    const { held, release } = gate();
    const state = await open(page, {
      decide: async () => {
        await held;
        return false;
      }
    });
    await row(page, '都不是').click();
    const dialog = sheet(page, '都不是');
    const back = dialog.getByRole('button', { name: '先不要' });
    await dialog.getByRole('button', { name: '不採用這筆事件' }).click();
    const send = dialog.getByRole('button', { name: '正在送出…' });
    await expect(send).toHaveAttribute('aria-disabled', 'true');
    await expect(back).toHaveAttribute('aria-disabled', 'true');
    await expect.poll(() => opacity(back)).toBeLessThan(1);
    await expect.poll(() => opacity(send)).toBeLessThan(1);
    expect(await opacity(back)).toBe(await opacity(send));
    await back.click({ force: true });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: '關閉' }).click();
    await expect(dialog).toHaveCount(0);
    release();
    await expect(card(page)).toHaveCount(0);
    expect(state.decisions).toHaveLength(1);
  });

  test('連按「不採用這筆事件」只送出一次', async ({ page }) => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const state = await open(page, {
      decide: async () => {
        await held;
        return false;
      }
    });
    await toStepTwo(page);
    const send = guest(page).getByRole('button', { name: /不採用|正在送出/u });
    const lit = await opacity(send);
    await send.click();
    await expect(send).toHaveText('正在送出…');
    await expect.poll(() => opacity(send)).toBeLessThan(lit);
    // 鎖住的按鈕用 aria-disabled，按了還是會收到 click。
    await send.click({ force: true });
    release();
    await expect(now(page)).toContainText(STEP_3);
    expect(state.decisions).toHaveLength(1);
  });

  const block = { kind: 'busy', displayLabel: '忙碌', startsAt: START };
  for (const { name, extra, blocks, reason } of [
    {
      name: '已經過了',
      extra: {
        startsAt: '2020-09-04T06:00:00.000Z',
        endsAt: '2020-09-04T06:30:00.000Z'
      },
      reason: '這個時間已經過了。請自己選別的時間，再補上客人資料。'
    },
    {
      name: '不是 30 分鐘',
      extra: { endsAt: '2030-09-04T07:00:00.000Z' },
      reason: '這一格不是 30 分鐘。請自己選別的時間，再補上客人資料。'
    },
    {
      name: '已經有人約',
      blocks: [{ ...block, endsAt: END }],
      reason: '這段時間已經設成不開放。請自己選別的時間，再補上客人資料。'
    },
    {
      name: '讀不到已約時段',
      blocks: null,
      // 原本的時間可能沒問題：不說「別的」。
      reason: '現在讀不到哪些時段已經約了。請自己選時間，再補上客人資料。'
    },
    {
      name: '讀不到事件時間',
      extra: { startsAt: null, endsAt: null },
      reason: '請自己選時間，再補上客人資料。'
    }
  ] as { name: string; extra?: Json; blocks?: Json[] | null; reason: string }[])
    test(`${name}：不說時間會帶好，但照樣可以去建立`, async ({ page }) => {
      await open(page, {
        candidates: [unknown(extra)],
        ...(blocks === undefined ? {} : { blocks })
      });
      await row(page, '客人預約').click();
      await expect(now(page).locator('p').first()).toHaveText(reason);
      await expect(guest(page)).not.toContainText('時間會先帶好');
      await guest(page).getByRole('button', { name: '去建立預約' }).click();
      await expect(page.locator('#booking-name')).toBeVisible();
      await expect(page.locator('#booking-suggestion-label')).toContainText(
        '來自 Google 日曆。'
      );
      // 沒有替他選時間：還是要自己選。
      await expect(page.locator('#booking-slot-hint')).toContainText('時');
      await expect(page.locator('#slots .is-selected')).toHaveCount(0);
    });
});

test.describe('中途返回：回到同一筆，停在對的那一步', () => {
  test('按「先不要」回到第 1 步', async ({ page }) => {
    const state = await open(page);
    await toWorkbench(page);
    await page.locator('#booking-leave').click();
    await expect(now(page)).toContainText(STEP_1);
    await expect(card(page)).toBeVisible();
    // 可以再去一次，時間照樣帶好。
    await guest(page).getByRole('button', { name: '去建立預約' }).click();
    await fillAndBook(page);
    await expect(now(page)).toContainText(STEP_2);
    expect(state.bookings).toHaveLength(1);
  });

  test('從選單按「日曆」回來（整頁重新載入）', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page);
    await toWorkbench(page);
    await page
      .getByRole('navigation')
      .getByRole('link', { name: /日曆/u })
      .click();
    await expect(now(page)).toContainText(STEP_1);
  });

  test('瀏覽器上一頁', async ({ page }) => {
    await open(page);
    await toWorkbench(page);
    await page.goBack();
    await expect(now(page)).toContainText(STEP_1);
    await expect(card(page)).toBeVisible();
  });

  test('有沒存的內容先問，選「繼續填」就留在原地', async ({ page }) => {
    await open(page);
    await toWorkbench(page);
    await page.locator('#booking-name').fill(NAME);
    await page.locator('#booking-leave').click();
    const ask = page.locator('.confirm-dialog');
    await expect(ask).toContainText('這一筆還沒建立');
    await ask.getByRole('button', { name: '繼續填' }).click();
    await expect(page.locator('#booking-name')).toHaveValue(NAME);
    await expect(guest(page)).toHaveCount(0);
    await page.locator('#booking-leave').click();
    await ask.getByRole('button', { name: '清掉並離開' }).click();
    await expect(now(page)).toContainText(STEP_1);
  });

  test('在工作臺的時候被別人處理掉：說明，不再打開步驟單', async ({ page }) => {
    const state = await open(page);
    await toWorkbench(page);
    state.candidates = [busy('cand_after', 5)];
    await page.locator('#booking-leave').click();
    await expect(page.locator('[data-status-line]')).toContainText(
      '剛才那一筆已經不在清單上'
    );
    await expect(guest(page)).toHaveCount(0);
  });

  test('預約建好後重新整理，還是第 2 步', async ({ page }) => {
    await open(page);
    await toWorkbench(page);
    await fillAndBook(page);
    await expect(now(page)).toContainText(STEP_2);
    await page.goto(REVIEW);
    await expect(now(page)).toContainText(STEP_2);
    // 自己關掉的不再跳出來；按那一列還是接著第 2 步。
    await guest(page).getByRole('button', { name: '關閉' }).click();
    await page.reload();
    await expect(card(page)).toBeVisible();
    await expect(guest(page)).toHaveCount(0);
    await row(page, '客人預約').click();
    await expect(now(page)).toContainText(STEP_2);
  });

  // 「關起來」要在按下去的當下就記好：等到 close 事件才記，馬上重新整理會來不及。
  for (const way of ['關閉', 'Escape'])
    test(`按${way}關掉的那一刻就記好，馬上重新整理也不會再跳出來`, async ({
      page
    }) => {
      await open(page);
      await toWorkbench(page);
      await fillAndBook(page);
      await expect(now(page)).toContainText(STEP_2);
      const step = guest(page).evaluate(
        (node, [how, id]) =>
          new Promise<number>((resolve) => {
            const read = () => {
              const all = Object.values({ ...sessionStorage }).find((text) =>
                text.startsWith(`{"${id}":`)
              );
              resolve(JSON.parse(all ?? '{}')[id!]);
            };
            node.dataset['ready'] = '';
            if (how === 'Escape') return node.addEventListener('cancel', read);
            const close = [...node.querySelectorAll('button')].find(
              (button) => button.textContent === how
            )!;
            close.click();
            return read();
          }),
        [way, ID]
      );
      if (way === 'Escape') {
        await expect(page.locator('dialog[data-ready]')).toHaveCount(1);
        await page.keyboard.press('Escape');
      }
      expect(await step).toBe(-2);
      await page.reload();
      await expect(card(page)).toBeVisible();
      await expect(guest(page)).toHaveCount(0);
    });

  // 從步驟單交出 A，填到一半回來改開 B，選「先不要」留著 A 的草稿，再把 A 送出。
  test('留著上一筆的草稿送出：回到送出的那一筆，不是後來按的那一筆', async ({
    page
  }) => {
    const other = 'cand_unknown_002';
    const state = await open(page, {
      candidates: [
        unknown(),
        unknown({
          candidateId: other,
          startsAt: '2030-09-05T06:00:00.000Z',
          endsAt: '2030-09-05T06:30:00.000Z'
        })
      ]
    });
    await toWorkbench(page);
    await page.locator('#booking-name').fill(NAME);
    await page.goBack();
    await guest(page).getByRole('button', { name: '關閉' }).click();
    await page
      .locator(`[data-candidate-id="${other}"]`)
      .getByRole('button', { name: '客人預約' })
      .click();
    await guest(page).getByRole('button', { name: '去建立預約' }).click();
    await page
      .locator('.confirm-dialog')
      .getByRole('button', { name: '先不要' })
      .click();
    await fillAndBook(page);
    await expect(now(page)).toContainText(STEP_2);
    await expect(guest(page).locator('.cp-value')).toContainText('9月4日');
    expect(state.bookings).toHaveLength(1);
    // 後來按的那一筆沒有做什麼，不會跟著跳出來。
    expect(await stored(page)).not.toContain(other);
    await guest(page).getByRole('button', { name: '關閉' }).click();
    await page.reload();
    await expect(card(page)).toBeVisible();
    await expect(guest(page)).toHaveCount(0);
    await row(page, '客人預約').click();
    await expect(now(page)).toContainText(STEP_2);
  });
});

/** 一個之後才放行的回答：量「還沒有結果」的那一段。 */
function gate() {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  return { held, release: () => release() };
}

/** 那個時段剛被別人（或自己前一次）約走。 */
const TAKEN = {
  error: {
    code: 'CONFLICT',
    reason: 'SLOT_TAKEN',
    message: '這個時段剛被約走。'
  }
};

// 建立預約送出去、還沒有回答就回到日曆審核：以前晚到的「成功」沒有人接，步驟單停在第 1
// 步，照著再建一次，同一位客人就變成兩筆。
test.describe('建立預約還沒有結果就回來', () => {
  const ways = [
    {
      name: '瀏覽器上一頁',
      leave: async (page: Page) => {
        await page.goBack();
      }
    },
    {
      name: '「先不要」再「清掉並離開」',
      leave: async (page: Page) => {
        await page.locator('#booking-leave').click();
        await page
          .locator('.confirm-dialog')
          .getByRole('button', { name: '清掉並離開' })
          .click();
      }
    }
  ];
  const pending = async (
    page: Page,
    leave: (page: Page) => Promise<void>,
    answer?: (route: Route) => Promise<void>
  ) => {
    const { held, release } = gate();
    const state = await open(page, {
      booking: async (_count, route) => {
        await hold(route, held);
        if (answer === undefined) return false;
        await answer(route);
        return true;
      }
    });
    await toWorkbench(page, press);
    await fillAndBook(page, press);
    await expect.poll(() => state.bookings.length).toBe(1);
    await leave(page);
    await expect(now(page)).toContainText('正在建立預約');
    // 不讓人馬上再建一次，也不讓人先說「已經建好了」。
    await expect(guest(page).getByRole('button')).toHaveText(['關閉']);
    return { state, release };
  };

  for (const { name, leave } of ways)
    test(`${name}：先說正在建立，建好就到第 2 步`, async ({ page }) => {
      const { state, release } = await pending(page, leave);
      release();
      await expect(now(page)).toContainText(STEP_2);
      expect(state.bookings).toHaveLength(1);
      expect(state.decisions).toEqual([]);
      // 重新整理也還是第 2 步。
      await page.goto(REVIEW);
      await expect(now(page)).toContainText(STEP_2);
    });

  test('步驟單關著的時候建好：清單上說一聲，再打開是第 2 步', async ({
    page
  }) => {
    const { release } = await pending(page, ways[0]!.leave);
    await page.keyboard.press('Escape');
    await expect(guest(page)).toHaveCount(0);
    // 還沒有結果：再打開一樣不能去建立。
    await row(page, '客人預約').click();
    await expect(now(page)).toContainText('正在建立預約');
    await page.keyboard.press('Escape');
    release();
    await expect(page.locator('[data-status-line]')).toContainText(
      '預約已建立'
    );
    await expect(guest(page)).toHaveCount(0);
    await row(page, '客人預約').click();
    await expect(now(page)).toContainText(STEP_2);
  });

  test('伺服器說沒有建立：寫出原因，可以再去一次', async ({ page }) => {
    const { release } = await pending(page, ways[1]!.leave, (route) =>
      route.fulfill({
        status: 409,
        json: { error: { code: 'SLOT_TAKEN', message: '這個時段剛被約走。' } }
      })
    );
    release();
    await expect(guest(page).getByRole('alert')).toContainText('沒有建立');
    await expect(now(page)).toContainText(STEP_1);
    await expect(
      guest(page).getByRole('button', { name: '去建立預約' })
    ).toBeVisible();
  });

  test('結果不明：請人先查，不推薦再建一次，重新整理後也記得', async ({
    page
  }) => {
    const { release } = await pending(page, ways[0]!.leave, (route) =>
      route.fulfill({ status: 500, json: {} })
    );
    release();
    const unsure = async () => {
      await expect(now(page)).toContainText('不確定預約有沒有建好');
      await expect(now(page)).toContainText('找預約');
      await expect(guest(page).locator('.cp-button-primary')).toHaveCount(0);
    };
    await unsure();
    await page.goto(REVIEW);
    await unsure();
    await guest(page).getByRole('button', { name: '已經建好了' }).click();
    await expect(now(page)).toContainText(STEP_2);
  });

  // 第一次結果不明，再送一次被拒絕：很可能就是被自己那一筆佔走，不能說成沒有建立。
  for (const where of ['在工作臺等到結果', '沒等到結果就回來'])
    test(`結果不明之後再送一次被拒絕，還是不確定（${where}）`, async ({
      page
    }) => {
      const second = gate();
      const state = await open(page, {
        booking: async (count, route) => {
          if (count > 1) await hold(route, second.held);
          await route.fulfill(
            count === 1
              ? { status: 500, json: {} }
              : { status: 409, json: TAKEN }
          );
          return true;
        }
      });
      await toWorkbench(page, press);
      await fillAndBook(page, press);
      await expect(page.locator('#booking-form-status')).toContainText(
        '不確定有沒有建立'
      );
      await page.goBack();
      await expect(now(page)).toContainText('不確定預約有沒有建好');
      await press(guest(page).getByRole('button', { name: '去建立預約' }));
      await press(
        page
          .locator('.confirm-dialog')
          .getByRole('button', { name: '清掉並打開' })
      );
      await fillAndBook(page, press);
      await expect.poll(() => state.bookings.length).toBe(2);
      if (where === '在工作臺等到結果') {
        second.release();
        await expect(page.locator('#booking-form')).toContainText('剛被約走');
        await page.goBack();
      } else {
        await page.goBack();
        await expect(now(page)).toContainText('正在建立預約');
        second.release();
      }
      for (const again of [false, true]) {
        if (again) await page.goto(REVIEW);
        await expect(now(page)).toContainText('不確定預約有沒有建好');
        await expect(guest(page).locator('.cp-button-primary')).toHaveCount(0);
      }
    });

  // 那個時段已經被約走：再帶一次同樣的時間，只會再失敗一次。
  for (const where of ['在工作臺等到結果', '沒等到結果就回來'])
    test(`時段剛被約走：請人自己選別的時間，不說會帶好（${where}）`, async ({
      page
    }) => {
      const answer = gate();
      const state = await open(page, {
        booking: async (_count, route) => {
          await hold(route, answer.held);
          await route.fulfill({ status: 409, json: TAKEN });
          return true;
        }
      });
      await toWorkbench(page, press);
      await fillAndBook(page, press);
      await expect.poll(() => state.bookings.length).toBe(1);
      if (where === '在工作臺等到結果') {
        answer.release();
        await expect(page.locator('#booking-form')).toContainText('剛被約走');
        await page.goBack();
      } else {
        await page.goBack();
        await expect(now(page)).toContainText('正在建立預約');
        answer.release();
        await expect(guest(page).getByRole('alert')).toContainText('沒有建立');
      }
      await expect(now(page)).toContainText('請自己選別的時間');
      await expect(now(page)).not.toContainText('時間會先帶好');
      await guest(page).getByRole('button', { name: '去建立預約' }).click();
      await page
        .locator('.confirm-dialog')
        .getByRole('button', { name: '清掉並打開' })
        .click();
      await expect(page.locator('#booking-suggestion')).toBeVisible();
      await expect(page.locator('#booking-suggestion')).not.toContainText(
        '14:00'
      );
      await expect(page.locator('[data-select-slot].is-selected')).toHaveCount(
        0
      );
    });

  test('改選的時間被約走：事件自己的時間還能約，下一次照樣帶好', async ({
    page
  }) => {
    await open(page, {
      booking: async (count, route) => {
        if (count > 1) return false;
        await route.fulfill({ status: 409, json: TAKEN });
        return true;
      }
    });
    await toWorkbench(page);
    // 事件是 14:00，櫃台改選 15:00，被約走的是 15:00。
    await page.locator('#slots').getByText('15:00').click();
    await fillAndBook(page);
    await expect(page.locator('#booking-form')).toContainText('剛被約走');
    await page.goBack();
    await expect(now(page)).toContainText('時間會先帶好，補上客人資料就行。');
    await guest(page).getByRole('button', { name: '去建立預約' }).click();
    await page
      .locator('.confirm-dialog')
      .getByRole('button', { name: '清掉並打開' })
      .click();
    await expect(page.locator('#booking-suggestion-label')).toContainText(
      '14:00'
    );
  });

  test('還沒有結果就重新載入日曆審核：不確定，不是當作沒建過', async ({
    page
  }) => {
    const { release } = await pending(page, ways[0]!.leave);
    await page.goto(REVIEW);
    await expect(now(page)).toContainText('不確定預約有沒有建好');
    release();
  });
});

test.describe('還沒刪 Google 那一格的提醒', () => {
  test('沒按「刪好了」就關掉：原位留一句，重新整理還在，按了才收', async ({
    page
  }) => {
    await open(page);
    await toStepTwo(page);
    await guest(page).getByRole('button', { name: '不採用這筆事件' }).click();
    await expect(now(page)).toContainText(STEP_3);
    await page.keyboard.press('Escape');
    await expect(reminder(page)).toContainText(REMIND);
    // 在原本的位置：前一張與後一張的中間；焦點留在這一格。
    expect(
      await page
        .locator('[data-candidates] > li')
        .evaluateAll((items) =>
          items.map(
            (item) =>
              (item as HTMLElement).dataset['candidateId'] ??
              (item as HTMLElement).dataset['remind']
          )
        )
    ).toEqual(['cand_before', ID, 'cand_after']);
    await expect(reminder(page).getByRole('link')).toBeFocused();
    // 處理完的結果四秒後會收掉，這一句不會。
    await page.waitForTimeout(5_000);
    await expect(reminder(page)).toBeVisible();

    const saved = await stored(page);
    expect(saved).toContain(ID);
    expect(saved).not.toContain('2030-09');
    expect(saved).not.toContain('9月');
    await page.reload();
    await expect(reminder(page)).toContainText(REMIND);
    await expect(
      reminder(page).getByRole('link', { name: '去 Google 日曆刪' })
    ).toHaveAttribute('href', 'https://calendar.google.com/calendar/r');
    await reminder(page).getByRole('button', { name: '刪好了' }).click();
    await expect(reminder(page)).toHaveCount(0);
    await page.reload();
    await expect(
      page.locator('[data-candidate-id="cand_after"]')
    ).toBeVisible();
    await expect(reminder(page)).toHaveCount(0);
  });

  test('清單空了提醒還在，也不說兩邊都一致', async ({ page }) => {
    await open(page, { candidates: [unknown()], role: 'manager' });
    await toStepTwo(page);
    await guest(page).getByRole('button', { name: '不採用這筆事件' }).click();
    await guest(page).getByRole('button', { name: '關閉' }).click();
    await expect(reminder(page)).toBeVisible();
    const lead = page.locator('[data-lead]');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(
      '沒有要確認的變更'
    );
    await expect(lead).toContainText('還有一格要到 Google 日曆刪掉。');
    await expect(lead).not.toHaveAttribute('data-clear');
    // 刪好了：兩份清單也都空了，才說一致。
    await reminder(page).getByRole('button', { name: '刪好了' }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(
      '日曆和診所都一致了'
    );
    await expect(lead).toHaveAttribute('data-clear', '');
    await expect(page.getByRole('heading', { level: 1 })).toBeFocused();
  });

  test('「不採用」回 500、其實已經拿掉：重新整理後還會提醒去刪', async ({
    page
  }) => {
    const state = await open(page, {
      decide: async (_count, route) => {
        state.candidates = [busy('cand_after', 5)];
        await route.fulfill({ status: 500, json: {} });
        return true;
      }
    });
    // 沒有經過工作臺，直接按「已經建好了」走到第 2 步的。
    await toStepTwo(page);
    await guest(page).getByRole('button', { name: '不採用這筆事件' }).click();
    await expect(guest(page).getByRole('alert')).toContainText('不確定');
    await page.reload();
    await expect(reminder(page)).toContainText(REMIND);
  });

  test('建好預約後改設成忙碌：不叫人刪掉剛設好的那一格', async ({ page }) => {
    await open(page);
    await toWorkbench(page);
    await fillAndBook(page);
    await expect(now(page)).toContainText(STEP_2);
    await guest(page).getByRole('button', { name: '關閉' }).click();
    await row(page, '忙碌').click();
    const dialog = sheet(page, '忙碌');
    await dialog.getByText('會議', { exact: true }).click();
    await dialog.getByRole('button', { name: '設成忙碌時段' }).click();
    await expect(card(page)).toHaveCount(0);
    await expect(page.locator('[data-status-line]')).toContainText(
      '客人不能再預約這段時間'
    );
    await expect(reminder(page)).toHaveCount(0);
    expect(await stored(page)).not.toContain(ID);
  });

  for (const answer of ['其實設好了', '真的沒設成'])
    test(`建好預約後改設成忙碌、結果不明（${answer}）：重新整理後不亂叫人去刪`, async ({
      page
    }) => {
      const state = await open(page, {
        decide: async (_count, route) => {
          if (answer === '其實設好了')
            state.candidates = [busy('cand_after', 5)];
          await route.fulfill({ status: 500, json: {} });
          return true;
        }
      });
      await toWorkbench(page);
      await fillAndBook(page);
      await expect(now(page)).toContainText(STEP_2);
      await guest(page).getByRole('button', { name: '關閉' }).click();
      await row(page, '忙碌').click();
      const dialog = sheet(page, '忙碌');
      await dialog.getByText('會議', { exact: true }).click();
      await dialog.getByRole('button', { name: '設成忙碌時段' }).click();
      await expect(dialog.getByRole('alert')).toContainText('不確定');
      // 沒重新整理就回去看「客人預約」，也不能把「不明」蓋掉。
      await dialog.getByRole('button', { name: '關閉' }).click();
      await row(page, '客人預約').click();
      await expect(now(page)).toContainText(STEP_2);
      await guest(page).getByRole('button', { name: '關閉' }).click();
      await page.reload();
      await expect(
        page.locator('[data-candidate-id="cand_after"]')
      ).toBeVisible();
      await expect(reminder(page)).toHaveCount(0);
      if (answer === '其實設好了')
        return expect(await stored(page)).not.toContain(ID);
      // 還在清單上：沒有設成，照原本的第 2 步做完，日曆上那一格才要刪。
      state.candidates = state.candidates.filter(
        (item) => item['candidateId'] === ID
      );
      await row(page, '客人預約').click();
      await guest(page).getByRole('button', { name: '不採用這筆事件' }).click();
      await expect(guest(page).getByRole('alert')).toContainText('不確定');
      state.candidates = [busy('cand_after', 5)];
      await page.reload();
      await expect(reminder(page)).toContainText(REMIND);
    });

  test('設成忙碌還在寫就重新整理：寫好以後不叫人刪剛設好的那一格', async ({
    page
  }) => {
    const { held, release } = gate();
    const state = await open(page, {
      // 伺服器收到了，第一次重讀以後才寫好；瀏覽器等不到回答。
      decide: async (_count, route) => {
        await hold(route, held);
        return false;
      }
    });
    await toWorkbench(page, press);
    await fillAndBook(page, press);
    await expect(now(page)).toContainText(STEP_2);
    await press(guest(page).getByRole('button', { name: '關閉' }));
    await setBusy(page);
    await expect.poll(() => state.decisions.length).toBe(1);
    // 還在等回答：卡片鎖著。
    await expect(card(page)).toHaveAttribute('aria-busy', 'true');
    await page.reload();
    // 第一次重讀：還沒寫好，看起來還在清單上。
    await expect(card(page)).toBeVisible();
    release();
    await expect.poll(() => state.candidates.length).toBe(2);
    await page.reload();
    await expect(
      page.locator('[data-candidate-id="cand_after"]')
    ).toBeVisible();
    await expect(reminder(page)).toHaveCount(0);
    expect(await stored(page)).not.toContain(ID);
  });

  test.describe('建好預約後設成忙碌、結果不明，在同一頁重讀', () => {
    /** 建好預約，按一次「設成忙碌時段」，伺服器沒有給結果；時鐘可以往前撥。 */
    async function unsure(page: Page, again = true) {
      const answers = { fail: true, tooFast: false };
      await page.clock.install();
      const state = await open(page, {
        decide: async (_count, route) => {
          if (answers.tooFast) await route.fulfill(TOO_FAST);
          else if (answers.fail) await route.abort();
          return answers.fail;
        }
      });
      await toWorkbench(page, press);
      await fillAndBook(page, press);
      await expect(now(page)).toContainText(STEP_2);
      await press(guest(page).getByRole('button', { name: '關閉' }));
      const set = async () => {
        const dialog = await setBusy(page);
        await expect(dialog.getByRole('alert')).toContainText('不確定');
        await press(dialog.getByRole('button', { name: '關閉' }));
      };
      /** 按標題旁邊的「重新整理」，等新的清單畫好。 */
      const reread = async () => {
        const answered = page.waitForResponse('**/v1/calendar/candidates');
        await press(page.locator('[data-refresh]'));
        await answered;
        await expect(page.locator('[data-refresh]')).toBeEnabled();
      };
      await set();
      if (again) await reread();
      await expect(card(page)).toBeVisible();
      return { answers, reread, set, state };
    }
    const gone = (state: { candidates: Json[] }) => {
      state.candidates = [busy('cand_after', 5)];
    };

    test('過了一分鐘還在清單上，才當作沒有設成', async ({ page }) => {
      const { reread, state } = await unsure(page);
      await page.clock.fastForward(61_000);
      await reread();
      await expect(card(page)).toBeVisible();
      gone(state);
      await reread();
      await expect(card(page)).toHaveCount(0);
      await expect(reminder(page)).toContainText(REMIND);
    });

    for (const again of [true, false])
      test(`改按「都不是」拿掉它（${again ? '重讀過' : '還沒重讀'}）：提醒要留著，重新整理也不跳出步驟單`, async ({
        page
      }) => {
        const { answers } = await unsure(page, again);
        answers.fail = false;
        await row(page, '都不是').click();
        await sheet(page, '都不是')
          .getByRole('button', { name: '不採用這筆事件' })
          .click();
        await expect(card(page)).toHaveCount(0);
        await expect(reminder(page)).toContainText(REMIND);
        await page.reload();
        await expect(reminder(page)).toContainText(REMIND);
        await expect(page.locator('dialog[open]')).toHaveCount(0);
      });

    for (const kind of ['都不是', '客人預約'])
      test(`按「${kind}」的「不採用」被擋下：還是不確定，寫好以後不叫人去刪`, async ({
        page
      }) => {
        const { answers, reread, state } = await unsure(page);
        answers.tooFast = true;
        await row(page, kind).click();
        const dialog = sheet(page, kind);
        await dialog.getByRole('button', { name: '不採用這筆事件' }).click();
        await expect(dialog.getByRole('alert')).toHaveText(
          '不確定「設成忙碌時段」有沒有完成。操作太快了，請等一分鐘再按。'
        );
        await dialog.getByRole('button', { name: '關閉' }).click();
        gone(state);
        await reread();
        await expect(card(page)).toHaveCount(0);
        await expect(reminder(page)).toHaveCount(0);
        expect(await stored(page)).not.toContain(ID);
      });

    test('「不採用」也不知道結果，再按又被擋下：可能已經拿掉了，提醒要留著', async ({
      page
    }) => {
      const { answers, reread, state } = await unsure(page);
      await row(page, '都不是').click();
      const dialog = sheet(page, '都不是');
      const send = dialog.getByRole('button', { name: '不採用這筆事件' });
      const said = dialog.getByRole('alert');
      await send.click();
      await expect(said).toContainText('不確定「不採用這筆事件」有沒有完成');
      answers.tooFast = true;
      await send.click();
      await expect(said).toHaveText(
        '不確定「不採用這筆事件」有沒有完成。操作太快了，請等一分鐘再按。'
      );
      await dialog.getByRole('button', { name: '關閉' }).click();
      gone(state);
      await reread();
      await expect(card(page)).toHaveCount(0);
      await expect(reminder(page)).toContainText(REMIND);
    });

    test('「不採用」也不知道結果，再按「設成忙碌」被擋下：可能已經拿掉了，提醒要留著', async ({
      page
    }) => {
      const { answers, reread, state } = await unsure(page);
      await row(page, '都不是').click();
      const none = sheet(page, '都不是');
      await none.getByRole('button', { name: '不採用這筆事件' }).click();
      await expect(none.getByRole('alert')).toContainText(
        '不確定「不採用這筆事件」有沒有完成'
      );
      await none.getByRole('button', { name: '關閉' }).click();
      answers.tooFast = true;
      const dialog = await setBusy(page);
      await expect(dialog.getByRole('alert')).toHaveText(
        '不確定「不採用這筆事件」有沒有完成。操作太快了，請等一分鐘再按。'
      );
      await dialog.getByRole('button', { name: '關閉' }).click();
      gone(state);
      await reread();
      await expect(card(page)).toHaveCount(0);
      await expect(reminder(page)).toContainText(REMIND);
    });

    // 前面那次「設成忙碌」早就看過還在清單上；之後「不採用」不知道結果，就可能已經拿掉了。
    // 前後不管再被擋下幾次、有沒有重讀，提醒都要留著。
    for (const { name, before, after, reload } of [
      {
        name: '重讀後「不採用」被擋下',
        before: [],
        after: ['都不是'],
        reload: true
      },
      {
        name: '之前「設成忙碌」又被擋下過',
        before: ['忙碌'],
        after: [],
        reload: false
      },
      {
        name: '前後「設成忙碌」都被擋下',
        before: ['忙碌'],
        after: ['忙碌'],
        reload: false
      }
    ])
      test(`「不採用」也不知道結果，${name}：提醒要留著`, async ({ page }) => {
        const { answers, reread, state } = await unsure(page);
        const send = async (kind: string) => {
          await press(row(page, kind));
          const dialog = sheet(page, kind);
          if (kind === '忙碌')
            await press(dialog.getByText('會議', { exact: true }));
          await press(
            dialog.getByRole('button', {
              name: kind === '忙碌' ? '設成忙碌時段' : '不採用這筆事件'
            })
          );
          await expect(dialog.getByRole('alert')).toBeVisible();
          await press(dialog.getByRole('button', { name: '關閉' }));
        };
        answers.tooFast = true;
        for (const kind of before) await send(kind);
        answers.tooFast = false;
        await send('都不是');
        if (reload) await reread();
        answers.tooFast = true;
        for (const kind of after) await send(kind);
        gone(state);
        await reread();
        await expect(card(page)).toHaveCount(0);
        await expect(reminder(page)).toContainText(REMIND);
      });

    test('再送一次又斷線：那一分鐘重新算，寫好以後不叫人去刪', async ({
      page
    }) => {
      const { reread, set, state } = await unsure(page);
      await page.clock.fastForward(50_000);
      await set();
      await page.clock.fastForward(15_000);
      await reread();
      await expect(card(page)).toBeVisible();
      gone(state);
      await reread();
      await expect(card(page)).toHaveCount(0);
      await expect(reminder(page)).toHaveCount(0);
      expect(await stored(page)).not.toContain(ID);
    });
  });

  // 送過什麼、結果知不知道，都照那一筆的編號記：清單重畫、步驟單關掉再打開都不會忘。
  test.describe('同一筆連續送好幾次', () => {
    type Answer = '斷線' | '太快' | '時段有客人' | '已經處理' | '做好了';
    /** 照順序回答每一次決定；held 的等放行才回答。 */
    async function start(page: Page) {
      const next: { answer: Answer; held?: Promise<void> }[] = [];
      const state = await open(page, {
        decide: async (_count, route) => {
          const { answer, held } = next.shift()!;
          await held;
          if (answer === '斷線') await route.abort();
          if (answer === '太快') await route.fulfill(TOO_FAST);
          if (answer === '時段有客人')
            await route.fulfill({ status: 409, json: BUSY_TAKEN });
          // 已經不在清單上的，伺服器不說原因。
          if (answer === '已經處理')
            await route.fulfill({
              status: 409,
              json: { error: { code: 'CONFLICT', message: '資料已更新。' } }
            });
          return answer !== '做好了';
        }
      });
      const SEND = { 忙碌: '設成忙碌時段', 都不是: STEP_2, 客人預約: STEP_2 };
      type Kind = keyof typeof SEND;
      /** 打開步驟單送出；同一張還開著就直接再按一次。 */
      const send = async (kind: Kind, answer: Answer, held?: Promise<void>) => {
        next.push({ answer, held });
        const dialog = sheet(page, kind);
        if (!(await dialog.isVisible())) await row(page, kind).click();
        if (kind === '忙碌')
          await dialog.getByText('會議', { exact: true }).click();
        const sent = state.decisions.length + 1;
        await dialog.getByRole('button', { name: SEND[kind] }).click();
        await expect.poll(() => state.decisions.length).toBe(sent);
        return dialog.getByRole('alert');
      };
      const shut = () =>
        page.getByRole('dialog').getByRole('button', { name: '關閉' }).click();
      const reread = async () => {
        const answered = page.waitForResponse('**/v1/calendar/candidates');
        await page.locator('[data-refresh]').click();
        await answered;
        await expect(page.locator('[data-refresh]')).toBeEnabled();
      };
      /** 在工作臺真的建好預約，關上步驟單。 */
      const book = async () => {
        await toWorkbench(page, press);
        await fillAndBook(page, press);
        await expect(now(page)).toContainText(STEP_2);
        await shut();
      };
      const leave = () => {
        state.candidates = [busy('cand_after', 5)];
      };
      /** 按了重新整理，清單照現在的樣子卡著；回傳的函式放行並等它畫好。 */
      const slowly = async () => {
        const { held, release } = gate();
        const { candidates } = state;
        await page.route(
          '**/v1/calendar/candidates',
          async (route) => {
            await held;
            await route.fulfill({ json: candidates });
          },
          { times: 1 }
        );
        await page.locator('[data-refresh]').click();
        return async () => {
          release();
          await expect(page.locator('[data-refresh]')).toBeEnabled();
        };
      };
      return { book, leave, reread, send, shut, slowly, state };
    }
    const BUSY_TAKEN = {
      error: {
        code: 'CONFLICT',
        reason: 'APPOINTMENT_IN_RANGE',
        message: '這段已有客人，先改期再採用。'
      }
    };

    test('「忙碌」先被擋下，同一張單再送才斷線：關掉再送也還是不確定，不叫人去刪', async ({
      page
    }) => {
      const { book, leave, reread, send, shut } = await start(page);
      await book();
      await expect(await send('忙碌', '時段有客人')).toContainText(
        '資料沒有變'
      );
      await expect(await send('忙碌', '斷線')).toContainText(
        '不確定「設成忙碌時段」有沒有完成'
      );
      await shut();
      // 其實上一次就設好了。
      leave();
      await expect(await send('忙碌', '時段有客人')).toContainText(
        '不確定「設成忙碌時段」有沒有完成'
      );
      await shut();
      await reread();
      await expect(card(page)).toHaveCount(0);
      await expect(reminder(page)).toHaveCount(0);
      expect(await stored(page)).not.toContain(ID);
    });

    test('「忙碌」不明，「不採用」還沒回答清單就沒有它了，之後才說被擋下：不叫人去刪', async ({
      page
    }) => {
      const { held, release } = gate();
      const { book, leave, reread, send, shut } = await start(page);
      await book();
      await send('忙碌', '斷線');
      await shut();
      await reread();
      await send('都不是', '太快', held);
      await shut();
      leave();
      await reread();
      await expect(card(page)).toHaveCount(0);
      release();
      await expect(page.locator('[data-status-line]')).toContainText(
        '不確定「設成忙碌時段」有沒有完成'
      );
      await expect(reminder(page)).toHaveCount(0);
      expect(await stored(page)).not.toContain(ID);
    });

    test('「忙碌」不明，「不採用」還沒回答清單就沒有它了，之後才說做好了：提醒要留著', async ({
      page
    }) => {
      const { held, release } = gate();
      const { book, leave, reread, send, shut } = await start(page);
      await book();
      await send('忙碌', '斷線');
      await shut();
      await send('都不是', '做好了', held);
      await shut();
      leave();
      await reread();
      await expect(card(page)).toHaveCount(0);
      release();
      await expect(reminder(page)).toContainText(REMIND);
    });

    test('「忙碌」還沒回答就重讀清單：不能再送第二個；被擋下以後照原本的提醒', async ({
      page
    }) => {
      const { held, release } = gate();
      const { book, leave, reread, send, shut, state } = await start(page);
      await book();
      await send('忙碌', '太快', held);
      await shut();
      await reread();
      await expect(card(page)).toHaveAttribute('aria-busy', 'true');
      await row(page, '都不是').click();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      expect(state.decisions).toHaveLength(1);
      release();
      await expect(card(page)).not.toHaveAttribute('aria-busy');
      // 「設成忙碌」確定沒有做：之後被擋下，資料就是沒有變。
      await expect(await send('都不是', '太快')).toContainText('資料沒有變');
      await shut();
      leave();
      await reread();
      await expect(reminder(page)).toContainText(REMIND);
    });

    test('步驟單開著時清單重畫，那一筆已經不在：再按「不採用」也不叫人去刪', async ({
      page
    }) => {
      const { book, leave, send, shut, slowly } = await start(page);
      await book();
      await send('忙碌', '斷線');
      await shut();
      // 其實設好了。清單還在讀的時候又打開步驟單。
      leave();
      const drawn = await slowly();
      await row(page, '客人預約').click();
      await drawn();
      await expect(card(page)).toHaveCount(0);
      await expect(await send('客人預約', '已經處理')).toHaveText(
        '這筆剛被別人處理過，已經不在清單上。'
      );
      await guest(page).getByRole('button', { name: '知道了' }).click();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(reminder(page)).toHaveCount(0);
      // 對話框先從畫面上消失，清掉紀錄的 close 事件晚一瞬間才到。
      await expect.poll(() => stored(page)).not.toContain(ID);
    });

    test('步驟單開著時清單重畫，那一筆已經不在：再按「忙碌」被擋下，也不說資料沒有變', async ({
      page
    }) => {
      const { leave, send, shut, slowly } = await start(page);
      await send('忙碌', '斷線');
      await shut();
      leave();
      const drawn = await slowly();
      await row(page, '忙碌').click();
      await drawn();
      await expect(card(page)).toHaveCount(0);
      await expect(await send('忙碌', '太快')).toContainText(
        '不確定「設成忙碌時段」有沒有完成'
      );
    });

    test('步驟單開著時清單重畫，那一筆已經不在：再按「不採用」成功，就要提醒去刪', async ({
      page
    }) => {
      const { book, leave, send, shut, slowly } = await start(page);
      await book();
      await send('忙碌', '斷線');
      await shut();
      // 「忙碌」其實沒有設成，拿掉它的是這一次「不採用」：兩次都收不到回答。
      leave();
      const drawn = await slowly();
      await send('都不是', '斷線');
      await drawn();
      await expect(card(page)).toHaveCount(0);
      await expect(reminder(page)).toHaveCount(0);
      // 同一張單再按：伺服器回「就是你剛才做好的」。
      await send('都不是', '做好了');
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(reminder(page)).toContainText(REMIND);
    });

    test('送出以前就開始讀的清單，畫好時那一筆還在：不當作沒有設成忙碌', async ({
      page
    }) => {
      const { book, leave, reread, send, shut, slowly } = await start(page);
      await book();
      const drawn = await slowly();
      await send('忙碌', '斷線');
      await shut();
      // 其實設好了，畫出來的是舊的清單。
      leave();
      await drawn();
      await send('都不是', '斷線');
      await shut();
      await reread();
      await expect(card(page)).toHaveCount(0);
      await expect(reminder(page)).toHaveCount(0);
    });

    test('改版前記下的「忙碌不明」，重新整理後那一筆不在了：不叫人去刪', async ({
      page
    }) => {
      const { leave } = await start(page);
      await page.evaluate(
        (id) =>
          sessionStorage.setItem('calPilotSteps', JSON.stringify({ [id]: -6 })),
        ID
      );
      leave();
      await page.reload();
      await expect(page.locator('[data-candidates] > .cp-event')).toHaveCount(
        1
      );
      await expect(reminder(page)).toHaveCount(0);
      expect(await stored(page)).not.toContain(ID);
    });

    test('先「忙碌」不明，才說預約已經建好了，「不採用」被擋下：不叫人去刪', async ({
      page
    }) => {
      const { leave, reread, send, shut } = await start(page);
      await send('忙碌', '斷線');
      await shut();
      await toStepTwo(page);
      await expect(await send('客人預約', '太快')).toContainText(
        '不確定「設成忙碌時段」有沒有完成'
      );
      await shut();
      leave();
      await reread();
      await expect(card(page)).toHaveCount(0);
      await expect(reminder(page)).toHaveCount(0);
      expect(await stored(page)).not.toContain(ID);
    });
  });

  test('步驟單第 3 步和清單上的提醒：同一個順序，「去 Google 日曆刪」都是主要的', async ({
    page
  }) => {
    const buttons = async (area: Locator) =>
      area
        .locator('.cp-actions > *')
        .evaluateAll((all) =>
          all.map((one) => [
            one.textContent,
            one.classList.contains('cp-button-primary')
          ])
        );
    const same = [
      ['刪好了', false],
      ['去 Google 日曆刪', true]
    ];
    for (const candidates of [undefined, [unknown()]]) {
      const state = await open(page, candidates ? { candidates } : {});
      await toStepTwo(page);
      await guest(page).getByRole('button', { name: '不採用這筆事件' }).click();
      await expect(now(page)).toContainText(STEP_3);
      expect(await buttons(now(page))).toEqual(same);
      await guest(page).getByRole('button', { name: '關閉' }).click();
      await expect(reminder(page)).toBeVisible();
      expect(await buttons(reminder(page))).toEqual(same);
      await reminder(page).getByRole('button', { name: '刪好了' }).click();
      expect(state.decisions).toHaveLength(1);
      await page.unrouteAll();
    }
  });

  test('清單空了只剩提醒：標題只在「變更」前面換行，不拆開一個詞', async ({
    page
  }) => {
    await open(page, { candidates: [unknown()] });
    await toStepTwo(page);
    await guest(page).getByRole('button', { name: '不採用這筆事件' }).click();
    await guest(page).getByRole('button', { name: '關閉' }).click();
    await expect(reminder(page)).toBeVisible();
    const heading = page.locator('h1[data-candidates-heading]');
    await expect(heading).toHaveText('沒有要確認的變更');
    await expect(heading.locator('wbr')).toHaveCount(1);
    await expect(page).toHaveTitle('沒有要確認的變更｜一森渼診所');
  });

  test('登出就清掉', async ({ page }) => {
    await open(page);
    await toStepTwo(page);
    await guest(page).getByRole('button', { name: '不採用這筆事件' }).click();
    await guest(page).getByRole('button', { name: '關閉' }).click();
    await expect(reminder(page)).toBeVisible();
    expect(await stored(page)).toContain(ID);
    await page.locator('[data-logout]').click();
    await expect.poll(() => stored(page).catch(() => ID)).not.toContain(ID);
  });
});

test.describe('忙碌', () => {
  test('原因不先選、沒選不送出；照原本的時間設成忙碌', async ({ page }) => {
    const state = await open(page);
    await row(page, '忙碌').click();
    const dialog = sheet(page, '忙碌');
    await expect(dialog.getByRole('radio')).toHaveCount(4);
    await expect(dialog.getByRole('radio', { checked: true })).toHaveCount(0);
    await expect(dialog.locator('[name="busyStartDate"]')).toBeHidden();
    const send = dialog.getByRole('button', { name: '設成忙碌時段' });
    await send.click();
    await expect(dialog.getByRole('alert')).toHaveText('請選原因。');
    expect(state.decisions).toEqual([]);
    await dialog.getByText('會議', { exact: true }).click();
    await expect(dialog.getByRole('radio', { name: '會議' })).toBeChecked();
    await send.click();
    await expect(dialog).toHaveCount(0);
    expect(state.decisions).toEqual([
      {
        path: `/v1/calendar/candidates/${ID}/correct`,
        body: {
          idempotencyKey: expect.any(String),
          expectedVersion: 3,
          kind: 'busy',
          busyReason: 'meeting',
          timeRange: { kind: 'timed', startsAt: START, endsAt: END }
        }
      }
    ]);
    await expect(page.locator('[data-status-line]')).toContainText(
      '客人不能再預約這段時間'
    );
  });

  test('「改時間」打開時間欄位，改過的才送出去', async ({ page }) => {
    const state = await open(page);
    await row(page, '忙碌').click();
    const dialog = sheet(page, '忙碌');
    await dialog.getByRole('button', { name: '改時間' }).click();
    await expect(dialog.locator('[name="busyStartDate"]')).toBeFocused();
    await expect(dialog.locator('[name="busyStartDate"]')).toHaveValue(
      '2030-09-04'
    );
    await expect(dialog.getByLabel('開始時間')).toHaveValue('14:00');
    await dialog.getByText('休假', { exact: true }).click();
    await dialog.getByLabel('結束時間').selectOption('13:00');
    await dialog.getByRole('button', { name: '設成忙碌時段' }).click();
    await expect(dialog.getByRole('alert')).toHaveText(
      '忙碌結束時間必須晚於開始時間。'
    );
    await expect(dialog.getByLabel('結束時間')).toBeFocused();
    await dialog.getByLabel('結束時間').selectOption('16:15');
    await dialog.getByRole('button', { name: '設成忙碌時段' }).click();
    await expect(dialog).toHaveCount(0);
    expect(state.decisions[0]?.body['timeRange']).toEqual({
      kind: 'timed',
      startsAt: START,
      endsAt: '2030-09-04T08:15:00.000Z'
    });
  });

  // OWNER-ANSWERS-2026-12-27：寫出是哪一天，但不會變成某個時間。
  test('整天的事件：步驟單寫出是哪一天，時間還是請人選', async ({ page }) => {
    const state = await open(page, {
      candidates: [
        unknown({
          startsAt: null,
          endsAt: null,
          allDay: { startDate: '2030-09-10', endDate: '2030-09-12' }
        })
      ]
    });
    await expect(
      card(page).getByRole('link', { name: '看 Google 上的標題' })
    ).toHaveAttribute(
      'href',
      'https://calendar.google.com/calendar/r/day/2030/9/10'
    );
    await row(page, '忙碌').click();
    const dialog = sheet(page, '忙碌');
    await expect(dialog.locator('.cp-value')).toHaveText(
      '9月10日（二）–9月11日（三）整天'
    );
    // 上面已經寫出是哪幾天，說明不能再說讀不到；「不含」的那一天也要講明。
    await expect(dialog.locator('[data-busy-note]')).toHaveText(
      '這段時間會設成不開放。這一格是整天的，請選要擋的時間。要擋整天就選「整天／跨日」，結束日期選最後一天的隔天。'
    );
    await expect(dialog.locator('[name="busyStartDate"]')).toHaveValue('');
    await expect(dialog.locator('[name="busyStartTime"]')).toHaveValue('');
    await dialog.getByRole('button', { name: '關閉' }).click();
    await row(page, '都不是').click();
    await sheet(page, '都不是')
      .getByRole('button', { name: '不採用這筆事件' })
      .click();
    await expect(
      page.getByText('已處理這一筆 9月10日（二）–9月11日（三）整天。')
    ).toBeVisible();
    expect(state.decisions[0]?.body).toEqual({
      idempotencyKey: expect.any(String),
      expectedVersion: 3
    });
  });

  test('讀不到時間：直接給時間欄位，整天也可以', async ({ page }) => {
    const state = await open(page, {
      candidates: [unknown({ startsAt: null, endsAt: null })]
    });
    await row(page, '忙碌').click();
    const dialog = sheet(page, '忙碌');
    await expect(dialog.locator('[name="busyStartDate"]')).toBeVisible();
    await expect(dialog.getByRole('button', { name: '改時間' })).toHaveCount(0);
    await dialog.getByText('其他', { exact: true }).click();
    await dialog.getByLabel('時間類型').selectOption('all_day');
    // 日期欄收得下五位數的年份：不送出，寫在那一格下面。
    await dialog.locator('[name="startDate"]').fill('12030-09-10');
    await dialog.locator('[name="endDate"]').fill('12030-09-12');
    await dialog.getByRole('button', { name: '設成忙碌時段' }).click();
    await expect(dialog.getByRole('alert')).toHaveText('請選擇開始日期。');
    await expect(dialog.locator('[name="startDate"]')).toBeFocused();
    expect(state.decisions).toEqual([]);
    await dialog.locator('[name="startDate"]').fill('2030-09-10');
    await dialog.locator('[name="endDate"]').fill('2030-09-12');
    await dialog.getByRole('button', { name: '設成忙碌時段' }).click();
    await expect(dialog).toHaveCount(0);
    expect(state.decisions[0]?.body).toMatchObject({
      busyReason: 'other',
      timeRange: {
        kind: 'all_day',
        startDate: '2030-09-10',
        endDate: '2030-09-12'
      }
    });
  });
});

test.describe('都不是', () => {
  test('寫清楚後果，按一次就送出；「先不要」什麼都不做', async ({ page }) => {
    const state = await open(page);
    await row(page, '都不是').click();
    const dialog = sheet(page, '都不是');
    await expect(dialog).toContainText(
      '不會新增預約或忙碌，Google 日曆那一格會留著。'
    );
    // 按一次就送出：不能復原寫在按鈕旁邊。
    await expect(dialog.locator('.cp-actions')).toBeInViewport();
    await expect(dialog.getByText('送出後無法復原。')).toBeInViewport({
      ratio: 1
    });
    await dialog.getByRole('button', { name: '先不要' }).click();
    await expect(dialog).toHaveCount(0);
    expect(state.decisions).toEqual([]);
    await row(page, '都不是').click();
    await dialog.getByRole('button', { name: '不採用這筆事件' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(card(page)).toHaveCount(0);
    expect(state.decisions).toEqual([
      {
        path: `/v1/calendar/candidates/${ID}/reject`,
        body: { idempotencyKey: expect.any(String), expectedVersion: 3 }
      }
    ]);
    // 沒有預約要刪，所以不留提醒。
    await expect(reminder(page)).toHaveCount(0);
  });
});

test.describe('沒有成功', () => {
  for (const { name, answer, message } of [
    {
      name: '斷線',
      answer: (route: Route) => route.abort(),
      message: '網路斷了，不確定「不採用這筆事件」有沒有完成'
    },
    {
      name: '500',
      answer: (route: Route) => route.fulfill({ status: 500, json: {} }),
      message: '不確定「不採用這筆事件」有沒有完成'
    },
    {
      name: '伺服器拒絕',
      answer: (route: Route) =>
        route.fulfill({
          status: 400,
          json: { error: { code: 'INVALID', message: '這筆資料不完整。' } }
        }),
      message: '「不採用這筆事件」沒有完成，資料沒有變。這筆資料不完整。'
    }
  ])
    test(`${name}：說明寫在步驟單裡，再按一次沿用同一個識別碼`, async ({
      page
    }) => {
      const state = await open(page, {
        decide: async (count, route) => {
          if (count > 1) return false;
          await answer(route);
          return true;
        }
      });
      await toStepTwo(page);
      const send = guest(page).getByRole('button', {
        name: '不採用這筆事件'
      });
      await send.click();
      const alert = guest(page).getByRole('alert');
      await expect(alert).toContainText(message);
      await expect(alert).toBeInViewport({ ratio: 1 });
      await expect(send).toBeInViewport({ ratio: 1 });
      await expect(send).toBeFocused();
      await send.click();
      await expect(now(page)).toContainText(STEP_3);
      const [first, second] = state.decisions.map(
        ({ body }) => body['idempotencyKey']
      );
      if (name === '伺服器拒絕') expect(second).not.toBe(first);
      else expect(second).toBe(first);
    });

  test('第 2 步被別人先處理：說明，接著看 Google 那一格', async ({ page }) => {
    const state = await open(page, {
      decide: async (_count, route) => {
        state.candidates = [busy('cand_after', 5)];
        await route.fulfill({
          status: 409,
          json: { error: { code: 'CONFLICT', message: '資料已更新。' } }
        });
        return true;
      }
    });
    await toStepTwo(page);
    await guest(page).getByRole('button', { name: '不採用這筆事件' }).click();
    await expect(now(page)).toContainText(STEP_3);
    await expect(guest(page).getByRole('alert')).toContainText(
      '這筆剛被別人處理過，已經不在清單上。'
    );
  });

  for (const [kind, send, booked] of [
    ['都不是', '不採用這筆事件', false],
    ['忙碌', '設成忙碌時段', false],
    ['都不是', '不採用這筆事件', true],
    ['忙碌', '設成忙碌時段', true]
  ] as const)
    test(`「${kind}」被別人先處理${booked ? '（預約已經建好）' : ''}：說明，按「知道了」關掉`, async ({
      page
    }) => {
      const state = await open(page, {
        decide: async (_count, route) => {
          state.candidates = [busy('cand_after', 5)];
          await route.fulfill({
            status: 409,
            json: { error: { code: 'CONFLICT', message: '資料已更新。' } }
          });
          return true;
        }
      });
      if (booked) {
        // 在工作臺真的建好的才會記住；自己按「已經建好了」的，關掉就回到第 1 步。
        await toWorkbench(page);
        await fillAndBook(page);
        await expect(now(page)).toContainText(STEP_2);
        await guest(page).getByRole('button', { name: '關閉' }).click();
      }
      await row(page, kind).click();
      const dialog = sheet(page, kind);
      if (kind === '忙碌')
        await dialog.getByText('會議', { exact: true }).click();
      await dialog.getByRole('button', { name: send }).click();
      await expect(dialog.getByRole('alert')).toContainText(
        `這筆剛被別人處理過，已經不在清單上。${booked ? '請看 Google 日曆上那一格還在不在，在的話再刪。' : ''}`
      );
      await expect(dialog.getByRole('button', { name: send })).toHaveCount(0);
      await dialog.getByRole('button', { name: '知道了' }).click();
      await expect(dialog).toHaveCount(0);
      await expect(card(page)).toHaveCount(0);
      await expect(reminder(page)).toHaveCount(booked ? 1 : 0);
    });

  const DELETED = {
    error: {
      code: 'CONFLICT',
      reason: 'CALENDAR_TAKEOVER_NOT_AVAILABLE',
      message: '這一格在 Google 日曆上已經刪掉了。'
    }
  };
  const SAID = `${DELETED.error.message}資料沒有變。`;
  for (const [kind, send] of [
    ['都不是', '不採用這筆事件'],
    ['忙碌', '設成忙碌時段'],
    ['客人預約', '不採用這筆事件']
  ] as const)
    test(`「${kind}」步驟單開著時那一格在 Google 被刪掉：寫出原因，不說被別人處理`, async ({
      page
    }) => {
      const state = await open(page, {
        decide: async (_count, route) => {
          state.candidates = [busy('cand_after', 5)];
          await route.fulfill({ status: 409, json: DELETED });
          return true;
        }
      });
      if (kind === '客人預約') await toStepTwo(page);
      else await row(page, kind).click();
      const dialog = sheet(page, kind);
      if (kind === '忙碌')
        await dialog.getByText('會議', { exact: true }).click();
      await dialog.getByRole('button', { name: send }).click();
      // 預約建好了的停在第 3 步，那裡本來就請人看那一格；別的按「知道了」關掉。
      await expect(dialog.getByRole('alert')).toHaveText(SAID);
      if (kind === '客人預約') await expect(now(page)).toContainText(STEP_3);
      else {
        await dialog.getByRole('button', { name: '知道了' }).click();
        await expect(dialog).toHaveCount(0);
      }
    });

  test('送出後關掉步驟單，那一格在 Google 被刪掉：清單上寫出原因', async ({
    page
  }) => {
    const { held, release } = gate();
    const state = await open(page, {
      decide: async (_count, route) => {
        await held;
        state.candidates = [busy('cand_after', 5)];
        await route.fulfill({ status: 409, json: DELETED });
        return true;
      }
    });
    await row(page, '都不是').click();
    const dialog = sheet(page, '都不是');
    await dialog.getByRole('button', { name: '不採用這筆事件' }).click();
    await dialog.getByRole('button', { name: '關閉' }).click();
    release();
    await expect(card(page)).toHaveCount(0);
    await expect(page.getByText(SAID)).toBeVisible();
    await expect(page.getByText('被別人處理過')).toHaveCount(0);
  });

  test('上一次不知道有沒有做好，那一格就在 Google 被刪掉：寫出原因，不說資料沒有變', async ({
    page
  }) => {
    const state = await open(page, {
      decide: async (count, route) => {
        if (count === 1) await route.abort();
        else {
          state.candidates = [busy('cand_after', 5)];
          await route.fulfill({ status: 409, json: DELETED });
        }
        return true;
      }
    });
    await row(page, '都不是').click();
    const dialog = sheet(page, '都不是');
    const send = dialog.getByRole('button', { name: '不採用這筆事件' });
    await send.click();
    await expect(dialog.getByRole('alert')).toContainText('不確定');
    await send.click();
    await expect(dialog.getByRole('alert')).toHaveText(
      `不確定「不採用這筆事件」有沒有完成，請重新整理頁面看結果。${DELETED.error.message}`
    );
  });

  test('Google 上又改過：換成新的時間，請人看過再按', async ({ page }) => {
    const state = await open(page, {
      decide: async (count, route) => {
        if (count > 1) return false;
        state.candidates = [
          unknown({
            expectedVersion: 4,
            startsAt: '2030-09-04T07:00:00.000Z',
            endsAt: '2030-09-04T07:30:00.000Z'
          })
        ];
        await route.fulfill({ status: 409, json: {} });
        return true;
      }
    });
    await toStepTwo(page);
    const send = guest(page).getByRole('button', { name: '不採用這筆事件' });
    await send.click();
    await expect(guest(page).getByRole('alert')).toHaveText(
      '這筆剛更新過。請看過時間再按一次。'
    );
    await expect(guest(page)).toContainText('15:00');
    await expect(now(page)).toContainText(STEP_2);
    await send.click();
    await expect(now(page)).toContainText(STEP_3);
    expect(state.decisions[1]?.body['expectedVersion']).toBe(4);
  });

  for (const [kind, send] of [
    ['都不是', '不採用這筆事件'],
    ['忙碌', '設成忙碌時段']
  ] as const)
    for (const later of ['做好了', '被別人先處理'] as const)
      test(`「${kind}」處理不了、不關步驟單再按一次，${later}：照結果收好`, async ({
        page
      }) => {
        const state = await open(page, {
          decide: async (count, route) => {
            if (count > 1 && later === '做好了') return false;
            if (count > 1) state.candidates = [busy('cand_after', 5)];
            await route.fulfill({ status: 409, json: {} });
            return true;
          }
        });
        await row(page, kind).click();
        const dialog = sheet(page, kind);
        if (kind === '忙碌')
          await dialog.getByText('會議', { exact: true }).click();
        const button = dialog.getByRole('button', { name: send });
        await button.click();
        await expect(dialog.getByRole('alert')).toHaveText(
          '這筆處理不了，再按也一樣。資料沒有變，請通知維護者。'
        );
        await button.click();
        if (later === '被別人先處理') {
          await expect(dialog.getByRole('alert')).toHaveText(
            '這筆剛被別人處理過，已經不在清單上。'
          );
          await expect(button).toHaveCount(0);
          await dialog.getByRole('button', { name: '知道了' }).click();
        }
        await expect(dialog).toHaveCount(0);
        await expect(card(page)).toHaveCount(0);
        expect(state.decisions).toHaveLength(2);
      });

  test('送出途中關掉步驟單：失敗寫在那張卡片上', async ({ page }) => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await open(page, {
      decide: async (_count, route) => {
        await held;
        await route.fulfill({ status: 500, json: {} });
        return true;
      }
    });
    await row(page, '都不是').click();
    const dialog = sheet(page, '都不是');
    await dialog.getByRole('button', { name: '不採用這筆事件' }).click();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    release();
    await expect(card(page).getByRole('alert')).toContainText(
      '不確定「不採用這筆事件」有沒有完成'
    );
  });

  test('兩筆都在途中關掉、都沒有成功：兩張卡片都打得開', async ({ page }) => {
    const { held, release } = gate();
    const second = 'cand_unknown_002';
    const state = await open(page, {
      candidates: [unknown(), unknown({ candidateId: second })],
      decide: async (_count, route) => {
        await held;
        await route.fulfill({ status: 500, json: {} });
        return true;
      }
    });
    const cards = [ID, second].map((id) =>
      page.locator(`li[data-candidate-id="${id}"]`)
    );
    const dialog = sheet(page, '都不是');
    for (const item of cards) {
      await item.getByRole('button', { name: '都不是' }).click();
      await dialog.getByRole('button', { name: '不採用這筆事件' }).click();
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
    }
    await expect.poll(() => state.decisions.length).toBe(2);
    release();
    for (const item of cards) {
      await expect(item.getByRole('alert')).toContainText('不確定');
      await item.getByRole('button', { name: '都不是' }).click();
      await expect(dialog).toBeVisible();
      await page.keyboard.press('Escape');
    }
  });

  test('去工作臺之前這一筆已經不在：留在步驟單裡說明', async ({ page }) => {
    const state = await open(page);
    await row(page, '客人預約').click();
    state.candidates = [];
    await guest(page).getByRole('button', { name: '去建立預約' }).click();
    await expect(guest(page).getByRole('alert')).toContainText(
      '已經不在清單上'
    );
    await expect(page.locator('#booking-section')).toBeHidden();
  });
});

test.describe('步驟單怎麼開、怎麼關', () => {
  for (const kind of ['客人預約', '忙碌', '都不是'])
    test(`${kind}：焦點進得去，Esc 關掉回到原本那一列`, async ({ page }) => {
      await open(page);
      await row(page, kind).focus();
      await page.keyboard.press('Enter');
      const dialog = sheet(page, kind);
      await expect(dialog).toBeVisible();
      // 報讀器：步驟單的名稱之後，唸目前那一步。
      const heading =
        kind === '客人預約'
          ? dialog.getByRole('heading', {
              name: '第 1 步，共 3 步： 到工作臺建立預約'
            })
          : dialog.getByRole('heading', { name: kind });
      await expect(heading).toBeFocused();
      // Tab 只在步驟單裡走。
      for (let press = 0; press < 12; press += 1) {
        await page.keyboard.press('Tab');
        expect(
          await page.evaluate(
            () =>
              document.activeElement === document.body ||
              document.activeElement?.closest('dialog') !== null
          )
        ).toBe(true);
      }
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await expect(row(page, kind)).toBeFocused();
    });

  for (const [width, height] of [
    [320, 568],
    [568, 320],
    [390, 844],
    [1280, 800]
  ] as const)
    for (const zoom of [1, 2])
      test(`${width}×${height}${zoom === 2 ? '、文字 200%' : ''}：主要按鈕看得到，蓋在底部選單上面`, async ({
        page
      }) => {
        await page.setViewportSize({ width, height });
        await open(page);
        if (zoom === 2) await doubleText(page);
        for (const [kind, primary] of [
          ['客人預約', '去建立預約'],
          ['忙碌', '設成忙碌時段'],
          ['都不是', '不採用這筆事件']
        ] as const) {
          await row(page, kind).click();
          const dialog = sheet(page, kind);
          const button = dialog.getByRole('button', { name: primary });
          await expect(button).toBeInViewport({ ratio: 0.99 });
          // 按得到的就是它：沒有被底部選單或別的東西蓋住。
          await expect
            .poll(() =>
              button.evaluate((node) => {
                const box = node.getBoundingClientRect();
                return document
                  .elementFromPoint(
                    box.x + box.width / 2,
                    box.y + box.height / 2
                  )
                  ?.closest('button')?.textContent;
              })
            )
            .toBe(primary);
          // 進場時會往上移 4px：等它停下來再量。
          await dialog.evaluate((node) =>
            Promise.all(node.getAnimations().map(({ finished }) => finished))
          );
          const box = await dialog.evaluate((node) => {
            const { left, right, bottom } = node.getBoundingClientRect();
            return {
              left,
              right,
              gap: window.innerHeight - bottom,
              spill: node.scrollWidth - node.clientWidth
            };
          });
          expect(box.spill).toBeLessThanOrEqual(0);
          if (width <= 768) {
            expect(box.left).toBe(0);
            expect(Math.abs(box.gap)).toBeLessThan(1);
          } else {
            // 電腦：置中，不超過其他視窗的寬度。
            expect(Math.abs(box.left - (width - box.right))).toBeLessThan(20);
            expect(box.right - box.left).toBeLessThanOrEqual(680);
          }
          await page.keyboard.press('Escape');
        }
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth - window.innerWidth
          )
        ).toBeLessThanOrEqual(0);
      });

  for (const width of [320, 390, 568])
    test(`${width}px、文字 200%：說明的逗號、句號不跑到行首，步驟標題不剩一個字`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await open(page);
      await doubleText(page);
      const check = async (words: Locator) => {
        await expect(words.first()).toBeVisible();
        const lines = await textLines(words);
        expect(lines.length).toBeGreaterThan(1);
        for (const line of lines) {
          expect(line).not.toMatch(/^[，。、；：」）]/);
          expect(line.length, line).toBeGreaterThan(1);
        }
      };
      await check(page.locator('.cp-lead'));
      await check(
        page.locator(
          `li[data-candidate-id="${ID}"] :is(.cp-detail, [data-ask] small)`
        )
      );
      const words = (kind: string) =>
        sheet(page, kind).locator('[data-now] :is(p, h3)');
      await row(page, '客人預約').click();
      await check(words('客人預約'));
      await sheet(page, '客人預約')
        .getByRole('button', { name: '已經建好了' })
        .click();
      await expect(now(page)).toContainText(STEP_2);
      await check(words('客人預約'));
      await page.keyboard.press('Escape');
      await row(page, '都不是').click();
      await check(words('都不是'));
    });

  // 「不一／樣的」「寫什／麼」「客／人約」「建／立」：放大文字時短詞被拆成兩行。
  for (const [width, zoom] of [
    [320, 100],
    [320, 200],
    [375, 200],
    [390, 200]
  ] as const)
    test(`${width}px、文字 ${zoom}%：標題、說明與三列選項的短詞整組不拆行`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await open(page);
      await doubleText(page, zoom);
      const heading = page.getByRole('heading', { level: 1 });
      await expect(heading).toHaveText('日曆和診所不一樣的');
      expect(await splitWords(heading, ['日曆和診所', '不一樣的'])).toEqual([]);
      const item = card(page);
      await expect(item.locator('.cp-detail')).toContainText(
        '先看 Google 上寫什麼'
      );
      expect(
        await splitWords(
          page.locator('.cp-event :is(.cp-headline, .cp-detail)'),
          [
            '這個事件',
            '要看一下',
            '忙碌時段',
            '標題',
            '寫什麼',
            '客人約不到',
            '這段時間'
          ]
        )
      ).toEqual([]);
      expect(
        await splitWords(item.locator('[data-ask] small'), [
          '工作臺',
          '建立',
          '分三步',
          '這段時間',
          '不給客人約',
          '清單',
          '拿掉'
        ])
      ).toEqual([]);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth
        )
      ).toBeLessThanOrEqual(0);
    });

  // 以前圖示不超過畫面寬的 5%：手機上字變大，圖示還是原來那麼小。
  for (const width of [320, 390, 1280])
    test(`${width}px：三列選項左邊的圖示和字一起放大`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await open(page);
      const sizes = () =>
        card(page)
          .locator('[data-ask] > svg:first-child')
          .evaluateAll((all) =>
            all.map((one) => one.getBoundingClientRect().width)
          );
      const before = await sizes();
      expect(before).toHaveLength(3);
      await doubleText(page);
      for (const [at, size] of (await sizes()).entries())
        expect(size / before[at]!).toBeCloseTo(2, 1);
    });

  // 捲過頭的話，「為什麼不能約？」會只剩半行，或躲在標題列後面。
  for (const [width, height, zoom] of [
    [375, 667, 1],
    [390, 844, 2],
    [1280, 800, 2]
  ] as const)
    test(`${width}×${height}${zoom === 2 ? '、文字 200%' : ''}：沒選原因就送出，從問題到紅字都看得到`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height });
      await open(page);
      if (zoom === 2) await doubleText(page);
      await row(page, '忙碌').click();
      const dialog = sheet(page, '忙碌');
      await dialog.getByRole('button', { name: '設成忙碌時段' }).click();
      await expect(dialog.getByRole('alert')).toHaveText('請選原因。');
      for (const words of [
        dialog.getByText('為什麼不能約？'),
        dialog.getByText('教育訓練'),
        dialog.getByRole('alert')
      ])
        // 上緣、下緣都沒有被視窗、標題列或送出鍵那一列蓋住。
        await expect
          .poll(() =>
            words.evaluate((node) => {
              const { left, top, bottom } = node.getBoundingClientRect();
              return [top + 2, bottom - 2].every((y) =>
                node.contains(
                  document
                    .elementFromPoint(left + 24, y)
                    ?.closest('legend, label, [role="alert"]') ?? null
                )
              );
            })
          )
          .toBe(true);
    });
});

// 一個主題、兩個畫面一條：每個畫面都要量字、跑 axe，四個畫面放在同一條，CI 慢的 WebKit 上
// 要半分鐘以上。
for (const theme of ['light', 'warm', 'dark']) {
  const start = async (page: Page) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await open(page);
    await page.evaluate(
      (name) => document.documentElement.setAttribute('data-theme', name),
      theme
    );
  };
  const check = async (page: Page, scope: string, words: string[]) => {
    const seen = words.map((part) => page.locator(`${scope} ${part}`).first());
    for (const part of seen) await expect(part).toBeVisible();
    // 等畫面停好只量一次：每量一次要截一張圖，慢的機器上一次就會超過 poll 的五秒。
    await settle(page);
    const ratios = await paintedContrasts(page, seen);
    for (const [index, part] of words.entries())
      expect(ratios[index], `${theme} ${scope} ${part}`).toBeGreaterThanOrEqual(
        4.5
      );
    // legacy：在這一頁跑完，規則一樣。預設會另開空白分頁整理結果，CI 的 WebKit 開一個
    // 分頁偶爾要十秒。它少驗的只有別的網站的內嵌框，要量的範圍裡沒有。（Safari 上登入元件
    // 會在頁面最外層放一個看不見的，兩種跑法都不看範圍外的。）
    await expect(page.locator(`${scope} iframe`)).toHaveCount(0);
    const { violations } = await new AxeBuilder({ page })
      .setLegacyMode()
      .include(scope)
      .withTags(['wcag2a', 'wcag2aa'])
      .analyze();
    expect(
      violations.filter(({ impact }) =>
        ['serious', 'critical'].includes(impact ?? '')
      ),
      theme
    ).toEqual([]);
  };

  test(`卡片與「忙碌」步驟單的字都看得清楚，沒有無障礙的嚴重問題（${theme}）`, async ({
    page
  }) => {
    await start(page);
    await check(page, `li[data-candidate-id="${ID}"]`, [
      '.cp-ask small',
      '.cp-ask h3'
    ]);
    await row(page, '忙碌').click();
    await sheet(page, '忙碌').getByText('會議', { exact: true }).click();
    await check(page, '.cp-steps', ['.cp-why label', '[data-busy-note]']);
  });

  test(`「客人預約」步驟單與提醒的字都看得清楚，沒有無障礙的嚴重問題（${theme}）`, async ({
    page
  }) => {
    await start(page);
    await toStepTwo(page);
    await check(page, '.cp-steps', [
      'li[data-done] h3',
      '[data-now] h3',
      '[data-now] p',
      '.cp-button-primary'
    ]);
    await guest(page).getByRole('button', { name: '不採用這筆事件' }).click();
    await expect(now(page)).toContainText(STEP_3);
    await guest(page).getByRole('button', { name: '關閉' }).click();
    await check(page, `[data-remind="${ID}"]`, ['p']);
  });
}

test('「不採用」不知道有沒有做到，再按又被擋下：還是說不確定', async ({
  page
}) => {
  await open(page, {
    decide: async (count, route) => {
      await route.fulfill(count === 1 ? { status: 503, json: {} } : TOO_FAST);
      return true;
    }
  });
  await row(page, '都不是').click();
  const dialog = sheet(page, '都不是');
  const send = dialog.getByRole('button', { name: '不採用這筆事件' });
  await send.click();
  await expect(dialog.getByRole('alert')).toHaveText(
    '不確定「不採用這筆事件」有沒有完成。請稍後再按一次，不會做兩次。'
  );
  await send.click();
  await expect(dialog.getByRole('alert')).toHaveText(
    '不確定「不採用這筆事件」有沒有完成。操作太快了，請等一分鐘再按。'
  );
});

for (const [name, hint] of [
  ['客人預約', '到工作臺建立，分三步'],
  ['忙碌', '這段時間不給客人約'],
  ['都不是', '從清單拿掉']
] as const)
  test(`按了「${name}」、檔案還沒到：寫出正在打開，其他的先不能按`, async ({
    page
  }) => {
    const { held, release } = gate();
    await page.route('**/modules/calendar-steps*.js', async (route) => {
      await held;
      await route.fallback();
    });
    await page.setViewportSize({ width: 320, height: 844 });
    await open(page);
    await doubleText(page);
    const asks = card(page).locator('[data-ask]');
    const pressed = asks.filter({ hasText: name });
    const height = async () => (await card(page).boundingBox())!.height;
    const before = await height();
    const said = pressed.locator('small');
    const parts = await said.innerHTML();
    expect(parts).toContain('<wbr>');
    await pressed.click();
    await expect(pressed).toHaveText(`${name}正在打開…`);
    await expect(card(page)).toHaveAttribute('aria-busy', 'true');
    await expect(asks.and(page.locator('[aria-disabled="true"]'))).toHaveCount(
      3
    );
    // 放大字時說明有好幾行，換成短的也不縮：下面的卡片不會跟著跳。
    expect(await height()).toBe(before);
    release();
    await expect(sheet(page, name)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(sheet(page, name)).toHaveCount(0);
    await expect(pressed).toHaveText(name + hint);
    // 可以換行的地方也要在：少了它，窄螢幕會從詞中間斷開。
    expect(await said.innerHTML()).toBe(parts);
    expect(await height()).toBe(before);
    await expect(pressed).toBeFocused();
    await expect(card(page)).not.toHaveAttribute('aria-busy');
    await expect(card(page).locator('[aria-disabled]')).toHaveCount(0);
  });

test('還在載入就連按兩下：只載一份、只開一張', async ({ page }) => {
  const { held, release } = gate();
  await page.route('**/calendar-steps*.css', async (route) => {
    await held;
    await route.fallback();
  });
  await open(page);
  const asked = page.waitForRequest('**/calendar-steps*.css');
  await row(page, '都不是').click();
  await asked;
  // 已經鎖住了，手還是按得下去。
  await row(page, '都不是').click({ force: true });
  release();
  await expect(sheet(page, '都不是')).toBeVisible();
  await expect(page.locator('dialog[open]')).toHaveCount(1);
  await expect(page.locator('link[href*="calendar-steps"]')).toHaveCount(1);
});

test('從日曆審核到工作臺：同一個樣式檔不載兩次', async ({ page }) => {
  await open(page);
  await toWorkbench(page);
  await expect(page.locator('link[href*="workbench-daily"]')).toHaveCount(1);
  await expect(page.locator('link[href*="clear-banner"]')).toHaveCount(1);
});

test('樣式或程式抓不到：卡片上說明，可以重新整理', async ({ page }) => {
  await page.route('**/calendar-steps*.css', (route) => route.abort());
  await open(page);
  await row(page, '都不是').click();
  await expect(card(page).getByRole('alert')).toContainText(
    '這個功能目前無法載入'
  );
  await expect(
    card(page).getByRole('button', { name: '重新整理頁面' })
  ).toBeVisible();
  await expect(row(page, '都不是')).toHaveText('都不是從清單拿掉');
  await expect(card(page)).not.toHaveAttribute('aria-busy');
});

test('合成測試環境：第 1 步多一條「補上資料」，直接補成預約', async ({
  page
}) => {
  const { held, release } = gate();
  await page.route('**/modules/calendar-pilot-tools*.js', async (route) => {
    await held;
    await route.fallback();
  });
  const state = await open(page, { patients: true });
  await row(page, '客人預約').click();
  await guest(page).getByRole('button', { name: '補上資料' }).click();
  await expect(
    guest(page).getByRole('button', { name: '正在打開…' })
  ).toBeVisible();
  release();
  const drawer = sheet(page, '補上資料');
  await expect(drawer).toBeVisible();
  await expect(guest(page)).toHaveCount(0);
  await expect(drawer.locator('[name="patientCode"]')).toBeFocused();
  await drawer.locator('[name="patientCode"]').selectOption('A17');
  await drawer.locator('[name="bookingKind"]').selectOption('initial');
  await drawer.locator('[name="serviceId"]').selectOption('service_snoring');
  await page.keyboard.press('Escape');
  await expect(row(page, '客人預約')).toBeFocused();
  expect(state.decisions).toEqual([]);
});

test('選時間的兩顆按鈕：報讀的名稱和畫面上的字一樣', async ({ page }) => {
  await open(page, {
    candidates: [
      unknown({
        kind: 'update_appointment',
        displayLabel: 'A17 初診 止鼾',
        validationErrors: [],
        appointmentId: 'appointment_steps_001',
        changedFields: ['startsAt', 'endsAt'],
        before: {
          startsAt: '2030-09-03T06:00:00.000Z',
          endsAt: '2030-09-03T06:30:00.000Z',
          displayLabel: 'A17 初診 止鼾'
        }
      })
    ]
  });
  await expect(row(page, '採用 Google 的時間')).toBeVisible();
  expect(await expectSpokenAsShown(page)).toBeGreaterThanOrEqual(2);
});
