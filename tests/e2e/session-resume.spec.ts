import type { Page, Response } from '@playwright/test';

import { serve, visit } from './support/followup';
import {
  blockGoogleWindow,
  closeGoogleWindow,
  finishGoogle,
  googleWindows,
  serveSignIn,
  signOutElsewhere,
  swapSignIn
} from './support/google-sign-in';
import { hold } from './support/hold';
import { expect, test } from './support/test';
import { doubleText, settle } from './support/text-size';
import {
  chooseCalendarSlot,
  chooseWho,
  openCard,
  openRescheduleFromCard,
  showAllAppointments,
  waitForScrollIdle
} from './support/workbench';
import { FAILURES, failing } from './support/failing-file.js';

// 登入過期後，同一個人 10 分鐘內在同一頁重新登入，可以接著填；其他情況一律清掉。
// 登入元件是真的，Google 與伺服器都是合成的；真的 Google 視窗要實機驗收。

const NAME = '合成客人接續';
const PHONE = '0912345678';
const at = (time: string, day = 16) =>
  new Date(`2030-10-${day}T${time}:00+08:00`).toISOString();

async function start(page: Page, seed: Parameters<typeof serve>[1] = {}) {
  await page.clock.install({ time: new Date('2030-10-16T09:00:00+08:00') });
  const served = await serve(page, {
    rows: [
      visit('appointment_one', {
        status: 'confirmed',
        startsAt: at('16:00'),
        endsAt: at('16:30'),
        patient: { name: '合成客人卡片', phone: '0912000333' }
      })
    ],
    ...seed
  });
  await page.route('**/v1/slots*', (route) =>
    route.fulfill({
      json: {
        slots: ['initial', 'follow_up'].flatMap((kind) =>
          ['10:00', '10:30'].map((time) => ({
            slotId: `slot_${kind}_${time.replace(':', '')}`,
            kind,
            startsAt: at(time, 18),
            available: true
          }))
        )
      }
    })
  );
  const signIn = await serveSignIn(page);
  await page.goto('/staff?internalTestBooking=1#overview');
  await expect(page.locator('.app-shell')).toBeVisible();
  await expect(page.locator('#sync-line')).toBeVisible();
  return { served, signIn };
}

const card = (page: Page) => page.getByRole('main', { name: '請重新登入' });
const signInButton = (page: Page) =>
  card(page).getByRole('button', { name: '重新登入，接著填' });
const loginPage = (page: Page) =>
  page.getByRole('button', { name: '用 Google 帳號登入' });

/**
 * 用到一半過期，按「重新整理」就會發現。剛好有一次在讀的話，這一按併進那一次，它可能在過期
 * 之前就回了成功：讀完（報讀的那一句寫上了）還沒發現，就再按一次。
 */
async function noticeExpired(page: Page, signIn: { expired: boolean }) {
  signIn.expired = true;
  // 背景同步可能搶先一步發現，這一顆就不在了。
  const refresh = () =>
    page.evaluate(() =>
      document.querySelector<HTMLElement>('#sync-refresh')?.click()
    );
  await refresh();
  const noticed = card(page).or(loginPage(page));
  const read = page.locator('#sync-said:not(:empty)');
  await expect(noticed.or(read).first()).toBeAttached();
  if ((await noticed.count()) === 0) await refresh();
}
async function expire(page: Page, signIn: { expired: boolean }) {
  await noticeExpired(page, signIn);
  await expect(card(page)).toBeVisible();
}
async function signBackIn(page: Page) {
  await expect(signInButton(page)).toBeEnabled();
  await signInButton(page).click();
  await expect(card(page)).toContainText('正在確認登入…');
  await finishGoogle(page);
  await expect(page.locator('.app-shell')).toBeVisible();
  await expect(card(page)).toHaveCount(0);
}
/** 清掉了：停在登入畫面，沒有自己換登入，也找不到先前的內容。 */
async function expectCleared(page: Page, sessions: string[]) {
  await expect(loginPage(page)).toBeVisible();
  await expect(page.locator('.app-shell')).toBeHidden();
  expect(sessions).toEqual([]);
  expect(await page.content()).not.toMatch(/合成客人|0912/);
}

async function fillBooking(page: Page) {
  await page.locator('[data-booking-shortcut]:visible').first().click();
  await expect(page.locator('#booking-name')).toBeVisible();
  await page.locator('#booking-name').fill(NAME);
  await page.locator('#booking-phone').fill(PHONE);
}

test('建立預約填到一半過期：畫面上找不到姓名電話；同一個人登入後還在，沒有自動送出', async ({
  page
}) => {
  const { served, signIn } = await start(page);
  await fillBooking(page);
  await expire(page, signIn);

  await expect(
    card(page).getByRole('heading', { name: '請重新登入' })
  ).toBeFocused();
  await expect(card(page)).toContainText(
    '登入過期了。10 分鐘內用同一個帳號重新登入，可以接著填剛才的內容。'
  );
  expect(await page.content()).not.toMatch(/合成客人|0912/);
  expect(await page.locator('html').ariaSnapshot()).not.toMatch(
    /合成客人|0912/
  );
  await expect(page.locator('.app-shell')).toHaveCount(0);

  await signBackIn(page);
  expect(await googleWindows(page)).toEqual([{ active: true, closed: true }]);
  await expect(page).toHaveURL(/#booking-section$/);
  await expect(page.locator('#booking-name')).toHaveValue(NAME);
  await expect(page.locator('#booking-phone')).toHaveValue(PHONE);
  await expect(page.locator('#status')).toContainText(
    '已重新登入，可以接著填。'
  );
  expect(signIn.sessions).toHaveLength(1);
  expect(served.posted).toEqual([]);
  // 接回來之後是能用的：重讀得到資料。
  await page.locator('#sync-refresh').click();
  await expect(page.locator('#sync-title')).toBeHidden();
});

test('卡片的改期與備註填到一半：保留超過 1 分鐘、按過 Esc，接回來都還在', async ({
  page
}) => {
  const { served, signIn } = await start(page);
  await page.goto('/staff?internalTestBooking=1#appointments-section');
  await showAllAppointments(page);
  const one = page.locator('[data-appointment-card="appointment_one"]');
  await openCard(one);
  const note = one.locator('.appt-note-input');
  await note.fill('合成備註寫到一半');
  const form = await openRescheduleFromCard(page, one);
  await chooseWho(form);
  await waitForScrollIdle(page);
  // 在畫面中間：太上面會被頂端那句話蓋住，焦點回來時本來就會讓開。
  await note.evaluate((field) =>
    field.scrollIntoView({ block: 'center', behavior: 'instant' })
  );
  const place = await note.boundingBox();
  await expire(page, signIn);
  await page.clock.runFor(65_000);
  await page.keyboard.press('Escape');
  await page.keyboard.press('/');
  await expect(card(page)).toBeVisible();
  expect(await page.content()).not.toMatch(/合成客人|0912|合成備註/);

  await signBackIn(page);
  await expect(page).toHaveURL(/#appointments-section$/);
  await expect(one).toHaveClass(/is-open/);
  await expect(note).toHaveValue('合成備註寫到一半');
  await expect(form).toBeVisible();
  expect(await note.boundingBox()).toEqual(place);
  await expect(form.locator('input[type="radio"]:checked')).not.toHaveCount(0);
  await expect(one).not.toContainText('剛被別人改過');
  // 接回來的表單真的送得出去；備註沒存就不給改期，這道檢查也還在。
  await note.fill('');
  await chooseCalendarSlot(form);
  await form.locator('button[type="submit"]').click();
  await expect(page.locator('#status')).toContainText('預約已改期');
  expect(served.posted.map(({ path }) => path)).toEqual([
    '/v1/bookings/appointment_one/reschedule'
  ]);
});

test('送出時才發現過期：沒有寫入，接回後說沒有送出，再按一次就好', async ({
  page
}) => {
  const { served, signIn } = await start(page);
  await page.goto('/staff?internalTestBooking=1#appointments-section');
  await showAllAppointments(page);
  const one = page.locator('[data-appointment-card="appointment_one"]');
  await openCard(one);
  await one.locator('.appt-note-input').fill('合成備註要送出');
  signIn.expired = true;
  const save = one.getByRole('button', { name: /儲存/ });
  await save.click();
  await expect(card(page)).toBeVisible();
  expect(served.posted).toEqual([]);
  await signBackIn(page);
  await expect(
    page.getByText('登入過期，剛才那一筆沒有送出，請再按一次。').first()
  ).toBeVisible();
  expect(served.posted).toEqual([]);
  await save.click();
  await expect.poll(() => served.posted.length).toBe(1);
  expect(served.posted[0]!.body.noteText).toBe('合成備註要送出');
});

test('回診指示還在存就過期，接回後才被拒絕：填的還在，說得出原因，可以再按', async ({
  page
}) => {
  const { served, signIn } = await start(page, {
    rows: [
      visit('appointment_visit_one', {
        startsAt: at('08:00'),
        endsAt: at('08:30')
      })
    ]
  });
  await page.goto('/staff?internalTestBooking=1#follow-up-section');
  await page.getByRole('button', { name: '登錄回診' }).click();
  const form = page.locator('[data-follow-up-form="appointment_visit_one"]');
  await form.locator('select[name="status"]').selectOption('required');
  await form.locator('select[name="wait"]').selectOption('30');
  const answered = Promise.withResolvers<void>();
  let sent = 0;
  await page.route('**/v1/bookings/*/follow-up', async (route) => {
    sent += 1;
    if (sent > 1) return route.fallback();
    await answered.promise;
    return route.fulfill({
      status: 409,
      json: { error: { code: 'CONFLICT', message: '這筆資料剛改過。' } }
    });
  });
  const save = form.locator('.follow-up-submit button').last();
  await save.click();
  await expect.poll(() => sent).toBe(1);
  await expire(page, signIn);
  await signBackIn(page);
  await expect(form.locator('select[name="wait"]')).toHaveValue('30');
  answered.resolve();
  await expect(page.locator('#status')).toContainText('這筆資料剛改過。');
  await expect(form.locator('select[name="wait"]')).toHaveValue('30');
  await save.click();
  await expect(page.locator('#status')).toContainText('回診指示已登錄');
  expect(served.posted).toHaveLength(1);
});

test('訊息上寫著客人名字時過期：說明卡找不到名字，接回來才看得到；換人登入也沒有', async ({
  page
}) => {
  const { signIn } = await start(page);
  await page.route('**/v1/bookings/*/notes', (route) =>
    route.fulfill({
      status: 409,
      json: { error: { code: 'CONFLICT', message: '這筆資料剛改過。' } }
    })
  );
  await page.goto('/staff?internalTestBooking=1#appointments-section');
  await showAllAppointments(page);
  const one = page.locator('[data-appointment-card="appointment_one"]');
  await openCard(one);
  await one.locator('.appt-note-input').fill('合成備註要送出');
  await one.getByRole('button', { name: /儲存/ }).click();
  const status = page.locator('#status');
  const said = '合成客人卡片 10月16日（三）16:00 未更新備註：這筆資料剛改過。';
  await expect(status).toHaveText(said);

  await expire(page, signIn);
  expect(await page.content()).not.toMatch(/合成客人|0912/);
  expect(await page.locator('html').ariaSnapshot()).not.toMatch(
    /合成客人|0912/
  );
  await signBackIn(page);
  await expect(one.locator('.appt-note-input')).toHaveValue('合成備註要送出');

  await one.getByRole('button', { name: /儲存/ }).click();
  await expect(status).toHaveText(said);
  await expire(page, signIn);
  signIn.role = 'front_desk';
  await expect(signInButton(page)).toBeEnabled();
  await signInButton(page).click();
  await finishGoogle(page);
  await expect(loginPage(page)).toBeVisible();
  expect(await page.content()).not.toMatch(/合成客人|0912/);
  await loginPage(page).click();
  await expect(page.locator('.app-shell')).toBeVisible();
  await expect(status).not.toContainText('合成客人');
});

test('存檔被退回後自己重讀，還沒讀完就過期：按「重新整理」還是會發現', async ({
  page
}) => {
  const { signIn } = await start(page);
  // 一次重讀分幾段問；先記下每一段還沒過期時的回答。
  const list = (url: URL) =>
    /^\/v1\/(bookings|consultants)$/.test(url.pathname);
  const answers = new Map<string, unknown>();
  const keep = async (response: Response) => {
    if (list(new URL(response.url())))
      answers.set(response.url(), await response.json());
  };
  page.on('response', keep);
  await page.locator('#sync-refresh').click();
  await expect(page.locator('#sync-said')).not.toBeEmpty();
  await expect.poll(() => answers.size).toBe(5);
  page.off('response', keep);
  await page.route('**/v1/bookings/*/notes', (route) =>
    route.fulfill({
      status: 409,
      json: { error: { code: 'CONFLICT', message: '這筆資料剛改過。' } }
    })
  );
  await page.goto('/staff?internalTestBooking=1#appointments-section');
  await showAllAppointments(page);
  const one = page.locator('[data-appointment-card="appointment_one"]');
  await openCard(one);
  await one.locator('.appt-note-input').fill('合成備註要送出');
  // 那一次重讀在過期之前就有了回答，按了「重新整理」才送到。
  const asked = Promise.withResolvers<void>();
  const pressed = Promise.withResolvers<void>();
  await page.exposeFunction('refreshPressed', () => pressed.resolve());
  await page.evaluate(() =>
    document
      .querySelector('#sync-refresh')!
      .addEventListener('click', () =>
        (window as unknown as { refreshPressed(): void }).refreshPressed()
      )
  );
  let reading = true;
  await page.route(list, async (route) => {
    const url = route.request().url();
    if (!reading) return route.fallback();
    if (url.includes('bookings')) asked.resolve();
    await pressed.promise;
    await route.fulfill({ json: answers.get(url) });
    // 每一段只問一次：問過的就換回真的（過期了）。
    answers.delete(url);
    reading = answers.size > 0;
  });
  await one.getByRole('button', { name: /儲存/ }).click();
  await asked.promise;
  await expire(page, signIn);
  await signBackIn(page);
  await expect(one.locator('.appt-note-input')).toHaveValue('合成備註要送出');
});

test('批次處理到一半過期：每一筆都說登入過期、沒有送出，接回來可以再按', async ({
  page
}) => {
  const { served, signIn } = await start(page, {
    rows: ['one', 'two', 'three'].map((id) =>
      visit(`appointment_${id}`, {
        status: 'confirmed',
        startsAt: at('16:00'),
        endsAt: at('16:30'),
        patient: { name: `合成客人${id}`, phone: '0912000333' }
      })
    )
  });
  await page.goto('/staff?internalTestBooking=1#appointments-section');
  await showAllAppointments(page);
  // 三筆都畫出來才全選：清單等樣式下載完才畫，先勾等於沒勾到。
  await expect(
    page.locator('#appointments [data-appointment-card]')
  ).toHaveCount(3);
  await page.locator('#appointment-select-all').check();
  const cancel = page.locator('#appointment-batch-cancel');
  await cancel.click();
  await page.locator('#appointment-batch-who input').first().check();
  await cancel.click();
  signIn.expired = true;
  await page.locator('dialog[open] .button-danger').click();
  await expect(card(page)).toBeVisible();
  await signBackIn(page);
  const status = page.locator('#status');
  await expect(status).toContainText('3 筆都未處理，仍保持勾選');
  const said = (await status.textContent())!;
  expect(said.split('登入過期，剛才那一筆沒有送出，請再按一次。')).toHaveLength(
    4
  );
  expect(said).not.toContain('權限');
  expect(served.posted).toEqual([]);
});

test('批次第一筆還沒回來就過期、又接回來：剩下的不自己送，留著勾選', async ({
  page
}) => {
  const { served, signIn } = await start(page, {
    rows: ['one', 'two', 'three'].map((id) =>
      visit(`appointment_${id}`, {
        status: 'confirmed',
        startsAt: at('16:00'),
        endsAt: at('16:30'),
        patient: { name: `合成客人${id}`, phone: '0912000333' }
      })
    )
  });
  let answer!: () => void;
  const slow = new Promise<void>((resolve) => (answer = resolve));
  let asked = 0;
  await page.route('**/v1/bookings/*/cancel', async (route) => {
    asked += 1;
    await slow;
    await route.fallback();
  });
  await page.goto('/staff?internalTestBooking=1#appointments-section');
  await showAllAppointments(page);
  // 三筆都畫出來才全選：清單等樣式下載完才畫，先勾等於沒勾到。
  await expect(
    page.locator('#appointments [data-appointment-card]')
  ).toHaveCount(3);
  await page.locator('#appointment-select-all').check();
  const cancel = page.locator('#appointment-batch-cancel');
  await cancel.click();
  await page.locator('#appointment-batch-who input').first().check();
  await cancel.click();
  await page.locator('dialog[open] .button-danger').click();
  await expect.poll(() => asked).toBe(1);
  await expire(page, signIn);
  await signBackIn(page);
  answer();
  const status = page.locator('#status');
  await expect(status).toContainText(
    '1 筆已取消並釋放時段；2 筆未處理，仍保持勾選'
  );
  expect(
    (await status.textContent())!.split(
      '登入過期，剛才那一筆沒有送出，請再按一次。'
    )
  ).toHaveLength(3);
  expect(asked).toBe(1);
  expect(served.posted).toHaveLength(1);
});

test('過期時停在「用量與匯出」：說明卡不說可以接著填，接回後請人重新填', async ({
  page
}) => {
  const { signIn } = await start(page);
  await page.goto('/staff?internalTestBooking=1#business-section');
  await expect(page.locator('#business-section')).toBeVisible();
  await expire(page, signIn);
  await expect(card(page)).toContainText('這一頁剛才填的不會保留。');
  await expect(card(page)).not.toContainText('接著填');
  const again = card(page).getByRole('button', { name: '重新登入' });
  await expect(again).toBeEnabled();
  await again.click();
  await expect(card(page)).toContainText('正在確認登入…');
  await finishGoogle(page);
  await expect(page).toHaveURL(/#business-section$/);
  await expect(page.locator('#status')).toContainText(
    '已重新登入。這一頁剛才填的沒有保留，請重新填。'
  );
});

test('確認框開著時過期：一起收掉，接回來可以再打開', async ({ page }) => {
  const { signIn } = await start(page);
  await page.goto('/staff?internalTestBooking=1#appointments-section');
  await showAllAppointments(page);
  const one = page.locator('[data-appointment-card="appointment_one"]');
  await openCard(one);
  await one.locator('.appt-note-input').fill('合成備註沒有存');
  const dialog = page.locator('dialog[open]');
  await one.locator('[data-appointment-open]').first().click();
  await expect(dialog).toBeVisible();
  await expire(page, signIn);
  await expect(page.locator('dialog')).toHaveCount(0);
  await signBackIn(page);
  await expect(dialog).toHaveCount(0);
  await expect(one.locator('.appt-note-input')).toHaveValue('合成備註沒有存');
  await one.locator('[data-appointment-open]').first().click();
  await expect(dialog).toBeVisible();
});

test('結果不明之後才過期：接回來重試，用的是第一次那一把鍵', async ({
  page
}) => {
  const { served, signIn } = await start(page, {
    bookingFails: [{ status: 503, error: { code: 'SERVICE_UNAVAILABLE' } }]
  });
  await page.goto('/staff?internalTestBooking=1#appointments-section');
  await showAllAppointments(page);
  const one = page.locator('[data-appointment-card="appointment_one"]');
  const form = await openRescheduleFromCard(page, one);
  await chooseWho(form);
  await chooseCalendarSlot(form);
  const submit = form.locator('button[type="submit"]');
  await submit.click();
  await expect.poll(() => served.posted.length).toBe(1);
  await expect(submit).toBeEnabled();
  await expire(page, signIn);
  // 比鍵原本的 5 分鐘還久。
  await page.clock.runFor(6 * 60_000);
  await signBackIn(page);
  await submit.click();
  await expect.poll(() => served.posted.length).toBe(2);
  const [first, second] = served.posted;
  expect(second!.body.idempotencyKey).toBe(first!.body.idempotencyKey);
});

test('清掉之後要有人按登入才會登入，重新整理也一樣；按了登入照常進工作臺', async ({
  page
}) => {
  const { signIn } = await start(page);
  await fillBooking(page);
  await expire(page, signIn);
  await expect(signInButton(page)).toBeEnabled();
  await page.clock.runFor(10 * 60_000 + 1_000);
  await expectCleared(page, signIn.sessions);
  for (let times = 0; times < 2; times += 1) {
    await page.reload();
    await expectCleared(page, signIn.sessions);
  }
  await loginPage(page).click();
  await expect(page.locator('.app-shell')).toBeVisible();
  await expect(page.locator('#sync-line')).toBeVisible();
  expect(signIn.sessions).toHaveLength(1);
  await expect(page.locator('#booking-name')).not.toHaveValue(NAME);
});

/**
 * 從登入畫面開始，按登入、選好帳號轉回來。工作臺在登入成立之前就先讀資料：扣住那幾個讀取，
 * 伺服器收下登入之後，叫 `refuseEarlyReads` 才回答 401。
 */
async function signInWithEarlyReads(page: Page, url: string) {
  await serve(page, {});
  const signIn = await serveSignIn(page);
  signIn.expired = true;
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let early!: () => void;
  const waiting = new Promise<void>((resolve) => (early = resolve));
  // 第一次讀取失敗、處理完了：頁面自己送一個記號（重新載入的途中不能問頁面）。
  await page.addInitScript(() => {
    new MutationObserver((_, watching) => {
      if (document.getElementById('status')?.dataset.state !== 'error') return;
      watching.disconnect();
      fetch('/privacy?handled').catch(() => {});
    }).observe(document, { subtree: true, attributeFilter: ['data-state'] });
  });
  // 從 Google 轉回來的那一頁開始載入以後才算；按下登入時，原本那一頁可能還在讀。
  let atGoogle = false;
  let returned = false;
  let done!: () => void;
  const handled = new Promise<void>((resolve) => (done = resolve));
  // WebKit 一開始重新載入就自己取消還沒回來的讀取，也不再送新的：401 不會到，一樣算處理完。
  page.on('requestfailed', (request) => {
    if (returned && request.url().includes('/v1/bookings')) done();
  });
  page.on('request', (request) => {
    if (returned && request.url().endsWith('/privacy?handled')) done();
    if (!request.isNavigationRequest()) return;
    returned ||= atGoogle;
    atGoogle ||= request.url().includes('/__/auth/handler');
  });
  await page.route('**/v1/bookings*', async (route) => {
    if (!returned || signIn.sessions.length > 0) return route.fallback();
    early();
    await hold(route, released);
    await route
      .fulfill({
        status: 401,
        json: { error: { code: 'AUTHENTICATION_REQUIRED' } }
      })
      .catch(() => {});
  });
  await page.route('**/v1/calendar-session', async (route) => {
    if (route.request().method() === 'POST') await waiting;
    return route.fallback();
  });
  return {
    signIn,
    /** 現在才回答 401，等工作臺處理完。 */
    refuseEarlyReads: () => {
      release();
      return handled;
    },
    enter: async () => {
      await page.goto(url);
      await loginPage(page).click();
    }
  };
}

for (const { name, url, landed } of [
  {
    name: '工作臺',
    url: '/staff?internalTestBooking=1#overview',
    landed: '.app-shell'
  },
  {
    name: '日曆審核',
    url: '/staff?internalTestBooking=1&calendarPilot=1',
    landed: '.cp-shell'
  }
])
  test(`登入之前送出的讀取，登入好了才被拒：只登入一次，停在${name}`, async ({
    page
  }) => {
    const { signIn, refuseEarlyReads, enter } = await signInWithEarlyReads(
      page,
      url
    );
    const calendar: Record<string, unknown> = {
      status: {
        health: 'healthy',
        activeSource: null,
        lastSuccessfulSyncAt: null,
        nextScheduledSyncAt: null,
        pendingCandidateCount: 0,
        conflictCount: 0,
        expiresAt: '2030-12-31T00:00:00.000Z'
      },
      availability: { sourceVersion: 1, blocks: [] }
    };
    await page.route('**/v1/calendar/*', (route) =>
      route.fulfill({
        json: calendar[new URL(route.request().url()).pathname.slice(13)] ?? []
      })
    );
    // 登入好了之後第一次確認身分的途中。
    let checks = 0;
    await page.route('**/v1/calendar-session/me', async (route) => {
      if (signIn.sessions.length > 0 && (checks += 1) === 1)
        await refuseEarlyReads();
      return route.fallback();
    });
    await enter();
    await expect(page.locator(landed)).toBeVisible();
    if (name === '工作臺')
      await expect(page.locator('#sync-line')).toBeVisible();
    await expect(loginPage(page)).toHaveCount(0);
    expect(signIn.sessions).toHaveLength(1);
  });

test('登入好了、正要重新載入時，登入之前的讀取才被拒：不出現「請重新登入」', async ({
  page
}) => {
  const { signIn, refuseEarlyReads, enter } = await signInWithEarlyReads(
    page,
    '/staff?internalTestBooking=1#overview'
  );
  let reloading!: () => void;
  const leaving = new Promise<void>((resolve) => (reloading = resolve));
  let go!: () => void;
  const gone = new Promise<void>((resolve) => (go = resolve));
  await page.route(/\/staff\?/, async (route) => {
    if (signIn.sessions.length > 0) {
      reloading();
      await hold(route, gone);
    }
    return route.fallback();
  });
  await enter();
  await leaving;
  const asked: string[] = [];
  page.on('request', (request) => asked.push(request.url()));
  await refuseEarlyReads();
  // 說明卡要顯示才下載，而且比記號早送。
  expect(asked.filter((url) => url.includes('session-ended'))).toEqual([]);
  go();
  await expect(page.locator('#sync-line')).toBeVisible();
  expect(signIn.sessions).toHaveLength(1);
});

// 在日曆審核頁當場登入不會重新載入：工作臺第一次的讀取比登入早送、被拒了，登入成立後要自己再讀。
test.describe('在日曆審核頁登入，接著去工作臺建立預約', () => {
  const REVIEW = '/staff?internalTestBooking=1&calendarPilot=1';
  const NEW = '新增這筆預約';
  const FOR = `為${NAME}建立預約`;
  const READING = '正在讀取工作臺資料…';

  type Answer = 'ok' | 'offline' | 500 | 401;
  /**
   * 登入頁按登入、選好帳號轉回來，伺服器過 `wait` 毫秒才收下登入。`reread` 是登入成立以後
   * 那一次讀取的回答；`release` 之前先扣住。回傳登入前後各讀了幾次。
   */
  async function signInOnReview(
    page: Page,
    {
      wait = 1_500,
      reread = 'ok',
      held = false,
      hash = '',
      button = NEW
    }: {
      wait?: number;
      reread?: Answer;
      held?: boolean;
      hash?: string;
      button?: string;
    } = {}
  ) {
    await serve(page, {});
    const signIn = await serveSignIn(page);
    signIn.expired = true;
    const calendar: Record<string, unknown> = {
      status: {
        health: 'healthy',
        activeSource: null,
        lastSuccessfulSyncAt: null,
        nextScheduledSyncAt: null,
        pendingCandidateCount: 1,
        conflictCount: 0,
        expiresAt: '2030-12-31T00:00:00.000Z'
      },
      availability: { sourceVersion: 1, blocks: [] },
      candidates: [
        {
          candidateId: 'cand_signin_one',
          sourceVersion: 1,
          expectedVersion: 0,
          kind: 'unmatched',
          status: 'unmatched',
          displayLabel: '未對應事件',
          startsAt: at('14:00', 18),
          endsAt: at('14:30', 18),
          validationErrors: ['title_format_invalid'],
          createdAt: at('09:00'),
          appointmentId: null,
          before: null,
          titlePrefill: {
            bookingKind: 'initial',
            serviceId: 'service_snoring',
            name: NAME,
            phoneDigits: PHONE,
            birthMonthDay: '--03-08'
          },
          ...(button === FOR
            ? {
                suggestedPatientId: 'patient_signin_one',
                suggestedPatientName: NAME
              }
            : {})
        }
      ]
    };
    await page.route('**/v1/calendar/*', (route) =>
      signIn.expired
        ? route.fallback()
        : route.fulfill({
            json:
              calendar[new URL(route.request().url()).pathname.slice(13)] ?? []
          })
    );
    await page.route('**/v1/calendar-session', async (route) => {
      if (route.request().method() === 'POST')
        await new Promise((resolve) => setTimeout(resolve, wait));
      return route.fallback();
    });
    const reads = { before: 0, after: 0 };
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/v1/bookings?range=upcoming*', async (route) => {
      if (signIn.sessions.length === 0) {
        reads.before += 1;
        return route.fallback();
      }
      reads.after += 1;
      if (held) await hold(route, released);
      if (reread === 'offline') return route.abort();
      if (reread !== 'ok')
        return route.fulfill({
          status: reread,
          json: {
            error: {
              code: reread === 401 ? 'AUTHENTICATION_REQUIRED' : 'INTERNAL'
            }
          }
        });
      return route.fallback();
    });
    await page.goto(`${REVIEW}${hash}`);
    await loginPage(page).click();
    await expect(page.getByRole('button', { name: button })).toBeVisible();
    return { signIn, reads, release };
  }

  for (const [wait, button] of [
    [1_500, NEW],
    [1_500, FOR],
    [0, NEW]
  ] as const)
    test(`按「${button}」就打開那一筆，工作臺的資料只重讀一次（登入等 ${wait} 毫秒）`, async ({
      page
    }) => {
      const { signIn, reads } = await signInOnReview(page, { wait, button });
      await page.getByRole('button', { name: button }).click();
      if (button === NEW)
        await expect(page.locator('#booking-name')).toHaveValue(NAME);
      await expect(page.locator('#booking-section')).toBeVisible();
      await expect(
        page.locator('[data-locked-time], #booking-slot-hint').first()
      ).toBeVisible();
      await expect(page.getByText(READING)).toBeHidden();
      // 登入以前那一次沒讀到的說明，不留到打開以後。
      await expect(page.getByText('請先登入後再操作')).toHaveCount(0);
      expect(reads.after).toBe(1);
      expect(signIn.sessions).toHaveLength(1);
    });

  for (const reread of ['offline', 500] as const)
    test(`再讀一次還是失敗（${reread}）：說打不開，按得到「重新載入」`, async ({
      page
    }) => {
      const { reads } = await signInOnReview(page, { reread });
      await page.getByRole('button', { name: NEW }).click();
      const failed = page.getByRole('main', { name: '工作臺打不開' });
      await expect(failed).toContainText('讀不到資料，可能是網路或系統不穩。');
      await expect(page.getByText(READING)).toBeHidden();
      await expect(page.locator('main:visible')).toHaveCount(1);
      // 伺服器出錯時，讀取本來就會自己補打一次；斷線不會。
      expect(reads.after).toBe(reread === 500 ? 2 : 1);
      await failed.getByRole('button', { name: '重新載入' }).click();
      await expect(page.getByRole('button', { name: NEW })).toBeVisible();
    });

  test('等的時候登入又過期：請人重新登入；重新載入、換一位登入，不帶前一位要開的那一筆', async ({
    page
  }) => {
    const { signIn, release } = await signInOnReview(page, {
      reread: 401,
      held: true
    });
    await page.getByRole('button', { name: NEW }).click();
    await expect(page.getByText(READING)).toBeVisible();
    signIn.expired = true;
    release();
    await expect(card(page)).toBeVisible();
    await expect(page.getByText(READING)).toBeHidden();
    expect(await page.content()).not.toMatch(/合成客人|0912/);
    // 下一位去工作臺。
    await page.unroute('**/v1/bookings?range=upcoming*');
    signIn.role = 'front_desk';
    await page.goto('/staff?internalTestBooking=1');
    await expect(page.locator('#sync-line')).toBeVisible();
    await expect(page.locator('#overview')).toBeVisible();
    await expect(page.locator('#booking-section')).toBeHidden();
    await expect(page.locator('#booking-name')).toHaveValue('');
  });

  test('等的時候沒有重新載入就換了人：讀好了，不帶前一位要開的那一筆', async ({
    page
  }) => {
    const { release } = await signInOnReview(page, { held: true });
    await page.getByRole('button', { name: NEW }).click();
    await expect(page.getByText(READING)).toBeVisible();
    await swapSignIn(page);
    release();
    await expect(page.locator('#sync-line')).toBeVisible();
    await settle(page);
    await expect(page.locator('#booking-section')).toBeHidden();
    await expect(page.locator('#booking-name')).toHaveValue('');
    expect(await page.content()).not.toMatch(/合成客人|0912/);
  });

  test('等的時候按上一頁：讀好了停在那一頁，不會又跳去建立預約', async ({
    page
  }) => {
    const { release, reads } = await signInOnReview(page, {
      held: true,
      hash: '#week-section'
    });
    await page.evaluate(() => {
      window.location.hash = 'overview';
    });
    await page.getByRole('button', { name: NEW }).click();
    await expect(page.getByText(READING)).toBeVisible();
    await page.goBack();
    release();
    await expect(page.locator('#week-section')).toBeVisible();
    await expect(page.locator('#sync-line')).toBeVisible();
    await page.waitForTimeout(300);
    await expect(page.locator('#week-section')).toBeVisible();
    await expect(page.locator('#booking-section')).toBeHidden();
    expect(reads.after).toBe(1);
  });
});

// 三種下載失敗都試：Safari 曾經重新整理之後不再下載，不管是怎麼失敗的。
for (const turn of Array.from({ length: 50 }, (_, i) => i + 1)) for (const how of FAILURES)
  test(`${turn} 工作臺的程式沒有下載到（${how}）：10 秒後說打不開，按得到「重新整理」`, async ({
    page
  }) => {
    await page.clock.install({ time: new Date('2030-10-16T09:00:00+08:00') });
    // Safari 17.4 以前沒有這個方法。
    await page.addInitScript(() => {
      delete (Element.prototype as Partial<Element>).checkVisibility;
    });
    await serve(page, {});
    await serveSignIn(page);
    const site = await failing(page, how, /\/admin-bootstrap[^/]*\.js/);
    await page.goto(`${site.origin}/staff?internalTestBooking=1`);
    const status = page.locator('#cal-pilot-boot-status');
    await expect(page.locator('html')).toHaveClass(/workbench-opening/);
    await expect(status).toContainText('正在讀取工作臺資料…');
    await page.clock.runFor(10_500);
    await expect(status).toContainText('工作臺打不開');
    await expect(status).not.toContainText('正在讀取');
    // 沒下載到的那一份馬上又讀了一次：Safari 重新整理才不會又拿失敗的那一份。
    await expect.poll(site.asked).toContain('fetch');
    site.repair();
    await status.getByRole('button', { name: '重新整理' }).click();
    await expect(page.locator('.app-shell')).toBeVisible();
  });

test.describe('一律清掉，回到登入畫面', () => {
  test('滿 10 分鐘', async ({ page }) => {
    const { signIn } = await start(page);
    await fillBooking(page);
    await expire(page, signIn);
    await expect(signInButton(page)).toBeEnabled();
    await page.clock.runFor(9 * 60_000);
    await expect(card(page)).toBeVisible();
    await page.clock.runFor(61_000);
    await expectCleared(page, signIn.sessions);
  });

  test('Google 視窗被瀏覽器擋住', async ({ page }) => {
    const { signIn } = await start(page);
    await fillBooking(page);
    await expire(page, signIn);
    await blockGoogleWindow(page);
    await expect(signInButton(page)).toBeEnabled();
    await signInButton(page).click();
    await expectCleared(page, signIn.sessions);
  });

  test('在 Google 視窗選了別的帳號：不會送出登入', async ({ page }) => {
    const { signIn } = await start(page);
    await fillBooking(page);
    await expire(page, signIn);
    signIn.picked = 'opaque_someone_else';
    await expect(signInButton(page)).toBeEnabled();
    await signInButton(page).click();
    await finishGoogle(page);
    await expectCleared(page, signIn.sessions);

    // 同一個分頁接著給下一個人登入：前一個人填的、開著的都沒有。
    await loginPage(page).click();
    await expect(page.locator('.app-shell')).toBeVisible();
    expect(await page.content()).not.toContain(NAME);
    await expect(page.locator('#booking-name')).toHaveValue('');
    await expect(page.locator('#booking-phone')).toHaveValue('');
  });

  test('重新登入後變成櫃台', async ({ page }) => {
    const { signIn } = await start(page);
    await fillBooking(page);
    await expire(page, signIn);
    signIn.role = 'front_desk';
    await expect(signInButton(page)).toBeEnabled();
    await signInButton(page).click();
    await finishGoogle(page);
    await expect(loginPage(page)).toBeVisible();
    await expect(page.locator('.app-shell')).toBeHidden();
    expect(await page.content()).not.toMatch(/合成客人|0912/);
    await loginPage(page).click();
    await expect(page.locator('.app-shell')).toBeVisible();
    expect(await page.content()).not.toContain(NAME);
  });

  test('別的分頁登出', async ({ page }) => {
    const { signIn } = await start(page);
    await fillBooking(page);
    await expire(page, signIn);
    await expect(signInButton(page)).toBeEnabled();
    await signOutElsewhere(page);
    await page.clock.runFor(2_000);
    await expectCleared(page, signIn.sessions);
  });

  // Firebase：停用的帳號、在別處登出（憑證被撤銷）的帳號，換新憑證時的回答。看的是代碼，
  // 不看狀態碼，也不會當成斷線留在卡片上。
  for (const [code, status] of [
    ['USER_DISABLED', 400],
    ['TOKEN_EXPIRED', 400],
    ['TOKEN_EXPIRED', 401]
  ] as const)
    test(`換新憑證時伺服器回 ${status} ${code}`, async ({ page }) => {
      const { signIn } = await start(page);
      await fillBooking(page);
      signIn.refreshFails = code;
      signIn.refreshStatus = status;
      await noticeExpired(page, signIn);
      await expectCleared(page, signIn.sessions);
    });
});

test('連不上、關掉視窗都留在說明卡，期限內可以再試', async ({ page }) => {
  const { signIn } = await start(page);
  await fillBooking(page);
  signIn.refreshFails = 'offline';
  await expire(page, signIn);
  await expect(card(page)).toContainText('現在連不上');
  await expect(signInButton(page)).toBeDisabled();
  delete signIn.refreshFails;
  await card(page).getByRole('button', { name: '再試一次' }).click();
  await expect(signInButton(page)).toBeEnabled();

  await signInButton(page).click();
  await expect(card(page)).toContainText('正在確認登入…');
  await closeGoogleWindow(page);
  // 登入元件在視窗關掉約 8 秒後才回報。
  await page.clock.runFor(12_000);
  await expect(card(page)).toContainText('還沒有登入');
  await signBackIn(page);
  await expect(page.locator('#booking-name')).toHaveValue(NAME);
});

test('按「不接著填」：先前的內容清掉', async ({ page }) => {
  const { signIn } = await start(page);
  await fillBooking(page);
  await expire(page, signIn);
  await card(page).getByRole('button', { name: '不接著填' }).click();
  await expect(card(page)).toHaveCount(0);
  await expect(page.locator('.app-shell')).toBeVisible();
  await expect(page.locator('#booking-name')).not.toHaveValue(NAME);
});

for (const width of [320, 375, 1280])
  test(`說明卡 ${width} 寬不用左右捲，放大文字也一樣；按鈕夠大`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 700 });
    const { signIn } = await start(page);
    await expire(page, signIn);
    await expect(
      card(page).getByRole('heading', { name: '請重新登入' })
    ).toBeFocused();
    await expect(signInButton(page)).toBeEnabled();
    const fits = () =>
      page.evaluate(
        () =>
          document.documentElement.scrollWidth <=
          document.documentElement.clientWidth
      );
    expect(await fits()).toBe(true);
    for (const button of await card(page).getByRole('button').all())
      expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    // 「正在確認登入…」出現時，下面那顆「不接著填」不移動。
    const leave = card(page).getByRole('button', { name: '不接著填' });
    const place = await leave.boundingBox();
    await signInButton(page).click();
    await expect(card(page)).toContainText('正在確認登入…');
    expect(await leave.boundingBox()).toEqual(place);
    await doubleText(page);
    expect(await fits()).toBe(true);
  });
