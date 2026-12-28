import type { Locator, Page } from '@playwright/test';

import { storageKey } from '../../apps/web/public/modules/state-schema.js';
import { linesOf } from './support/line-breaks';
import {
  type Answer,
  fillLookup,
  NOW,
  openBooking,
  openSlots,
  PAUSED,
  toReturnForm
} from './support/online-booking';
import {
  chooseNationality,
  pickRescheduleSlot,
  styled
} from './support/patient';
import { click, press, type Tap } from './support/tap';
import { expect, test } from './support/test';
import { doubleText } from './support/text-size';

// 完成頁跟著改期、取消的結果走：眼前的內容不跳、時間與 Google 日曆網址不留舊的、
// 結果不明時不給加進日曆。姓名、電話、編號都是合成值。

const MINE = 'appointment_synthetic_0099';
const OTHER = 'appointment_synthetic_0042';
const LATER = '2027-01-15T07:00:00.000Z';
const LATEST = '2027-01-16T08:00:00.000Z';
const FIRST_TEXT = /1月13日.*15:00/;

type Reply = {
  startsAt?: string;
  status?: number;
  code?: string;
  reason?: string;
  /** 伺服器回 200，內容卻斷在一半。 */
  cut?: boolean;
  message?: string;
  paused?: boolean;
};
type Sent = {
  id: string;
  action: string;
  key: string;
  seen: unknown;
  answer: (reply?: Reply) => Promise<void>;
};

const heading = (page: Page) => page.locator('#booking-complete-heading');
const card = (page: Page) => page.locator('#booking-result');
const google = (page: Page) => page.locator('#add-to-google-calendar');
const reminder = (page: Page) => page.locator('#booking-complete-reminder');
const dialog = (page: Page) => page.locator('#booking-management-dialog');
const stamp = (startsAt: string) =>
  startsAt.replace(/[-:]/g, '').replace(/\.\d{3}/, '');

/** 完成頁的 Google 日曆按鈕看得到，而且寫的是這個時間。 */
async function expectCalendar(page: Page, startsAt: string) {
  await expect(google(page)).toBeVisible();
  await expect(reminder(page)).toBeVisible();
  await expect(google(page)).toHaveAttribute(
    'href',
    new RegExp(stamp(startsAt))
  );
}

// 這個檔的準備步驟用 `press`，不用滑鼠。真的用滑鼠點的留在：「關掉視窗之後結果才到」每一條
// （開視窗、改期、取消、關閉）、「診所幫忙改了時間或取消」（查詢其他預約）、「斷線後按重試」、
// 「按過再約一筆之後才到」，以及走完整個訂位流程的「建立預約回了成功、內容卻斷掉」。

/** 約好一筆回診，停在完成頁；改期與取消的答覆由測試決定什麼時候回來。 */
async function complete(page: Page) {
  // 不約今天：今天的過了 10:00 就不能再自己改。
  await openBooking(page, { slots: openSlots('2027-01-13', 30) });
  await toReturnForm(page, press);
  await press(page.locator('#confirm-patient-booking'));
  await expect(heading(page)).toBeVisible();
  await expect(heading(page)).toHaveText('預約已建立');
  await styled(page, 'patient-managed');
  const sent: Sent[] = [];
  await page.route(
    /\/v1\/bookings\/[^/]+\/(?:reschedule|cancel)$/,
    async (route) => {
      const [, id, action] = /bookings\/([^/]+)\/(\w+)$/.exec(
        new URL(route.request().url()).pathname
      )!;
      let done = () => {};
      const finished = new Promise<void>((resolve) => (done = resolve));
      const reply = await new Promise<Reply>((resolve) =>
        sent.push({
          id: id!,
          action: action!,
          key: (route.request().postDataJSON() as { idempotencyKey: string })
            .idempotencyKey,
          seen: (route.request().postDataJSON() as { seen?: unknown }).seen,
          answer: async (value = {}) => {
            resolve(value);
            await finished;
          }
        })
      );
      await route.fulfill(
        reply.cut
          ? {
              contentType: 'application/json',
              body: `{"appointmentId":"${id}","status":"conf`
            }
          : reply.status === undefined
            ? {
                json: {
                  appointmentId: id,
                  // 取消的答覆只有狀態，沒有時間（CancelAppointmentResponse）。
                  ...(action === 'cancel'
                    ? { status: 'cancelled' }
                    : {
                        status: 'confirmed',
                        startsAt: reply.startsAt ?? LATER
                      })
                }
              }
            : {
                status: reply.status,
                ...(reply.paused
                  ? { headers: { 'X-Clinic-Maintenance': 'on' } }
                  : {}),
                json: {
                  error: {
                    code: reply.code,
                    reason: reply.reason,
                    message: reply.message
                  }
                }
              }
      );
      done();
    }
  );
  return {
    sent,
    /** 等第 `count` 次送出，拿到它。 */
    take: async (count: number) => {
      await expect.poll(() => sent.length).toBe(count);
      return sent[count - 1]!;
    }
  };
}

const openCard = (page: Page, tap: Tap = press) =>
  tap(page.locator('#booking-result-manage'));
async function reschedule(page: Page, tap: Tap = press, slot?: 'first') {
  await pickRescheduleSlot(page, slot === 'first' ? undefined : 'last', tap);
  await tap(page.getByRole('button', { name: '確認改期' }));
}
async function cancel(page: Page, tap: Tap = press) {
  await tap(page.locator('[data-managed-cancel]'));
  await tap(page.getByRole('button', { name: '確認取消' }));
}

/**
 * 按「查詢其他預約」再查一次。`found` 是查到的那一筆；回傳的函式讓讀到的內容回來，
 * 讀到的是按下去那時候的樣子。
 */
async function searchAgain(
  page: Page,
  found: {
    id: string;
    startsAt: string;
    status?: string;
    name?: string;
  },
  tap: Tap = press
) {
  await page.route('**/v1/return-lookup', (route) =>
    route.fulfill({
      json: {
        outcome: 'existing',
        sessionId: `return_session_${found.id}`,
        appointmentId: found.id,
        startsAt: found.startsAt,
        maskedName: found.name ?? '測○甲',
        expiresAt: new Date(Date.parse(NOW) + 900_000).toISOString()
      }
    })
  );
  let answer = () => {};
  const answered = new Promise<void>((resolve) => (answer = resolve));
  let asked = () => {};
  const asking = new Promise<void>((resolve) => (asked = resolve));
  await page.route(`**/v1/bookings/${found.id}`, async (route) => {
    asked();
    await answered;
    await route.fulfill({
      json: {
        appointmentId: found.id,
        status: found.status ?? 'confirmed',
        startsAt: found.startsAt,
        bookingKind: 'follow_up',
        slotId: 'slot_follow_up_20270113_1500'
      }
    });
  });
  await tap(page.locator('[data-lookup-again]'));
  await fillLookup(page, tap);
  await asking;
  return async () => {
    answer();
    await expect(page.locator('#booking-lookup-status')).toContainText(
      '找到 1 筆預約'
    );
    await expect(page.locator('.booking-lookup-card')).toBeVisible();
  };
}

/** 查詢視窗現在的樣子：卡片、訊息和焦點。 */
const inDialog = (page: Page) =>
  dialog(page).evaluate((node) => ({
    text: (node as HTMLElement).innerText,
    focus: node.contains(document.activeElement)
      ? document.activeElement!.outerHTML
      : null
  }));

/** 不會再有別的變化：等答覆處理完，畫面也畫過。 */
const settled = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        setTimeout(
          () =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          300
        )
      )
  );

// 最短的放在最前面：每個 worker 的第一條要多等瀏覽器啟動和第一個分頁（CI 的 WebKit 上
// 平常共 2～7 秒，測試機停頓時量到過 16 秒）。
for (const [width, percent] of [
  [320, 100],
  [320, 200],
  [390, 100],
  [390, 200],
  [1280, 100]
] as const)
  test(`第一步的測試提示整組換行（${width}px，文字 ${percent}%）`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await openBooking(page);
    const notice = page.locator('#patient-announcement');
    await expect(notice).toContainText(
      '目前為測試版本，輸入的資料會送到診所的測試伺服器。'
    );
    if (percent !== 100) await doubleText(page, percent);
    for (const words of [
      '測試中：',
      '測試版本，',
      '輸入的資料',
      '會送到',
      '診所的',
      '測試伺服器。'
    ])
      expect(await linesOf(page, '#patient-announcement', words)).toBe(1);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth
      )
    ).toBeLessThanOrEqual(0);
  });

test.describe('關掉視窗之後結果才到', () => {
  const top = (page: Page, selector: string) =>
    page
      .locator(selector)
      .first()
      .evaluate((node) => node.getBoundingClientRect().top);

  for (const [name, act, done] of [
    ['改期', reschedule, '預約已改期'],
    ['取消', cancel, '預約已取消']
  ] as const)
    for (const [width, height, percent] of [
      [320, 568, 100],
      [390, 664, 100],
      [320, 568, 150],
      [390, 664, 150],
      [320, 568, 200],
      [390, 664, 200]
    ] as const) {
      const size = `${width}px${percent === 100 ? '' : `，文字 ${percent}%`}`;
      /** 按下確認、結果還沒回來就關掉視窗；回傳的函式讓結果回來。 */
      const closeEarly = async (page: Page) => {
        await page.setViewportSize({ width, height });
        const { take } = await complete(page);
        if (percent !== 100) {
          await doubleText(page, percent);
          // 這時頁首不黏在上面，會跟著捲走；390 寬 150% 還放得下，照樣黏著。
          await expect(page.locator('body[data-header-scrolls]')).toHaveCount(
            width === 390 && percent === 150 ? 0 : 1
          );
        }
        await openCard(page, click);
        await act(page, click);
        const { answer } = await take(1);
        await page.locator('#booking-management-close').click();
        await expect(dialog(page)).toBeHidden();
        // 視窗先收起來，下一拍才把焦點還給原本的按鈕；等它還完，測試才移焦點。
        await settled(page);
        return async () => {
          await answer();
          await expect(heading(page)).toHaveText(done);
          await settled(page);
        };
      };

      test(`${name}、沒有捲走：完成標題不藏在頁首後面（${size}）`, async ({
        page
      }) => {
        const arrive = await closeEarly(page);
        // 文字放大時，「查詢／取消回診」在第二屏：捲回來看著標題。
        await heading(page).evaluate((node) => {
          const header = document.querySelector('.patient-header')!;
          if (
            node.getBoundingClientRect().top <
            Math.max(0, header.getBoundingClientRect().bottom)
          )
            node.scrollIntoView({ block: 'center', behavior: 'instant' });
        });
        await arrive();
        const under = await page.evaluate(
          () =>
            document
              .querySelector('#booking-complete-heading')!
              .getBoundingClientRect().top -
            Math.max(
              0,
              document.querySelector('.patient-header')!.getBoundingClientRect()
                .bottom
            )
        );
        expect(under).toBeGreaterThanOrEqual(0);
        expect(await top(page, '#booking-complete-heading')).toBeLessThan(
          height / 2
        );
      });

      for (const where of ['剛捲過卡片', '捲到頁尾'] as const)
        test(`${name}、${where}：眼前的內容留在原地（${size}）`, async ({
          page
        }) => {
          const arrive = await closeEarly(page);
          const link = '.patient-footer a';
          await page.locator(link).first().focus();
          await page.evaluate((end) => {
            const box = document
              .querySelector('.booking-complete')!
              .getBoundingClientRect();
            window.scrollTo({
              top: end
                ? document.documentElement.scrollHeight
                : window.scrollY + box.bottom - 120,
              behavior: 'instant'
            });
          }, where === '捲到頁尾');
          const before = await top(page, link);
          await arrive();
          await expect(page.locator(link).first()).toBeFocused();
          expect(Math.abs((await top(page, link)) - before)).toBeLessThan(1.5);
        });
    }
});

// 只縮短過渡的時間不夠：Safari 要晚幾格才套上新樣式，這期間查詢視窗那句「找到 1 筆
// 預約」還留著舊的內距，下面的比對讀不到它。
test('減少動態：預約頁的過渡都關掉，換樣子的當下就到位', async ({ page }) => {
  await complete(page);
  await openCard(page);
  await expect(page.locator('.booking-lookup-card')).toBeVisible();
  const moving = await page.evaluate(() =>
    [...document.querySelectorAll('*')].flatMap((node) =>
      [undefined, '::before', '::after']
        .filter(
          (part) => getComputedStyle(node, part).transitionProperty !== 'none'
        )
        .map((part) => `${node.localName}.${node.className}${part ?? ''}`)
    )
  );
  expect(moving).toEqual([]);
});

test.describe('換了查詢之後結果才到', () => {
  for (const [name, act, done] of [
    ['改期', reschedule, '預約已改期'],
    ['取消', cancel, '預約已取消']
  ] as const)
    test(`${name}：完成頁跟著換，查詢視窗裡別人的卡片、訊息、焦點都不動`, async ({
      page
    }) => {
      const { take } = await complete(page);
      await openCard(page);
      await act(page);
      const { answer } = await take(1);
      const found = await searchAgain(page, {
        id: OTHER,
        startsAt: '2027-01-20T09:00:00.000Z',
        name: '測○乙'
      });
      await found();
      await settled(page);
      const before = await inDialog(page);
      expect(before.text).toContain('測○乙');
      expect(before.focus).not.toBeNull();
      await answer();
      await expect(heading(page)).toHaveText(done);
      if (name === '改期') {
        await expect(card(page)).toHaveText(/1月15日.*15:00/);
        await expectCalendar(page, LATER);
      } else {
        await expect(card(page)).toContainText('已取消');
        await expect(google(page)).toBeHidden();
      }
      await settled(page);
      expect(await inDialog(page)).toEqual(before);
      // 完成頁也不出現後一個人的資料。
      await expect(page.locator('.booking-complete')).not.toContainText('乙');
      await expect(page.locator('.booking-complete')).not.toContainText(
        '1月20日'
      );
    });

  test('查詢先讀到新的時間：完成頁先換，改期的結果晚到也一樣', async ({
    page
  }) => {
    const { take } = await complete(page);
    await openCard(page);
    await reschedule(page);
    const { answer } = await take(1);
    const found = await searchAgain(page, { id: MINE, startsAt: LATER });
    await found();
    await expect(heading(page)).toHaveText('預約已改期');
    await expect(card(page)).toHaveText(/1月15日.*15:00/);
    await expectCalendar(page, LATER);
    await answer();
    await settled(page);
    await expect(heading(page)).toHaveText('預約已改期');
    await expect(card(page)).toHaveText(/1月15日.*15:00/);
    await expectCalendar(page, LATER);
  });

  test('查詢讀到的還是舊時間、比改期的結果晚到：完成頁不改回舊的', async ({
    page
  }) => {
    const { take } = await complete(page);
    await openCard(page);
    await reschedule(page);
    const { answer } = await take(1);
    const found = await searchAgain(page, {
      id: MINE,
      startsAt: '2027-01-13T07:00:00.000Z'
    });
    await answer();
    await expect(heading(page)).toHaveText('預約已改期');
    await found();
    await settled(page);
    await expect(card(page)).toHaveText(/1月15日.*15:00/);
    await expectCalendar(page, LATER);
  });

  test('診所幫忙改了時間或取消：查詢讀到，完成頁跟著換', async ({ page }) => {
    await complete(page);
    await openCard(page);
    await (
      await searchAgain(page, { id: MINE, startsAt: LATEST }, click)
    )();
    await expect(heading(page)).toHaveText('預約已改期');
    await expect(card(page)).toHaveText(/1月16日.*16:00/);
    await expectCalendar(page, LATEST);
    await (
      await searchAgain(
        page,
        { id: MINE, startsAt: LATEST, status: 'cancelled' },
        click
      )
    )();
    await expect(heading(page)).toHaveText('預約已取消');
    await expect(google(page)).toBeHidden();
  });

  test('改的不是完成頁那一筆：完成頁不動', async ({ page }) => {
    const { take } = await complete(page);
    await openCard(page);
    await (
      await searchAgain(page, {
        id: OTHER,
        startsAt: '2027-01-20T09:00:00.000Z'
      })
    )();
    await reschedule(page);
    const first = await take(1);
    expect(first.id).toBe(OTHER);
    await first.answer({ status: 503, code: 'SERVICE_UNAVAILABLE' });
    await expect(page.locator('#booking-lookup-status')).toHaveAttribute(
      'data-state',
      'error'
    );
    await expectCalendar(page, '2027-01-13T07:00:00.000Z');
    await retry(page);
    await (await take(2)).answer();
    await expect(page.locator('#booking-lookup-status')).toContainText(
      '預約已改期'
    );
    await expect(heading(page)).toHaveText('預約已建立');
    await expect(card(page)).toHaveText(FIRST_TEXT);
    await expectCalendar(page, '2027-01-13T07:00:00.000Z');
  });

  for (const [name, reply] of [
    ['成功', {}],
    ['結果不明', { status: 503, code: 'SERVICE_UNAVAILABLE' }]
  ] as const)
    test(`按過「再約一筆」之後才到（${name}）：什麼都不動`, async ({
      page
    }) => {
      const { take } = await complete(page);
      await openCard(page);
      await reschedule(page);
      const { answer } = await take(1);
      await page.locator('#booking-management-close').click();
      await page.locator('#book-another').click();
      await expect(page.locator('[data-booking-step="1"]')).toBeVisible();
      await settled(page);
      const look = () =>
        page.evaluate(() => ({
          text: document.querySelector('main')!.innerText,
          complete: document.querySelector('.booking-complete')!.outerHTML,
          scroll: window.scrollY,
          focus: document.activeElement!.outerHTML
        }));
      const before = await look();
      await answer(reply);
      await settled(page);
      expect(await look()).toEqual(before);
    });
});

test.describe('連續改', () => {
  test('改期兩次：完成頁是第二次的時間', async ({ page }) => {
    const { take } = await complete(page);
    await openCard(page);
    await reschedule(page);
    await (await take(1)).answer();
    await expect(card(page)).toHaveText(/1月15日.*15:00/);
    await expect(page.locator('#booking-lookup-status')).toContainText(
      '預約已改期'
    );
    await reschedule(page, press, 'first');
    await (await take(2)).answer({ startsAt: LATEST });
    await expect(card(page)).toHaveText(/1月16日.*16:00/);
    await expectCalendar(page, LATEST);
  });

  test('改期後馬上取消：完成頁是「預約已取消」，沒有加入日曆', async ({
    page
  }) => {
    const { take } = await complete(page);
    await openCard(page);
    await reschedule(page);
    await (await take(1)).answer();
    await expect(heading(page)).toHaveText('預約已改期');
    await expect(page.locator('#booking-lookup-status')).toContainText(
      '預約已改期'
    );
    await cancel(page);
    await (await take(2)).answer();
    await expect(heading(page)).toHaveText('預約已取消');
    await expect(card(page)).toContainText('已取消');
    await expect(google(page)).toBeHidden();
    await expect(reminder(page)).toBeHidden();
  });

  for (const [name, second, check] of [
    [
      '第二次改期',
      reschedule,
      async (page: Page) => {
        await expect(card(page)).toHaveText(/1月16日.*16:00/);
        await expectCalendar(page, LATEST);
      }
    ],
    [
      '取消',
      cancel,
      async (page: Page) => {
        await expect(heading(page)).toHaveText('預約已取消');
        await expect(google(page)).toBeHidden();
      }
    ]
  ] as const)
    test(`第一次改期的結果比${name}晚到：不蓋掉後面那一次`, async ({
      page
    }) => {
      const { take } = await complete(page);
      await openCard(page);
      await reschedule(page);
      const first = await take(1);
      await (
        await searchAgain(page, {
          id: MINE,
          startsAt: '2027-01-13T07:00:00.000Z'
        })
      )();
      await second(page);
      await (await take(2)).answer({ startsAt: LATEST });
      await check(page);
      await first.answer({ startsAt: LATER });
      await settled(page);
      await check(page);
    });
});

test('伺服器已經回成功、時段還在重讀：完成頁和日曆網址已經是新的', async ({
  page
}) => {
  const { take } = await complete(page);
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const slots = page.waitForRequest('**/v1/slots');
  await page.route('**/v1/slots', async (route) => {
    await held;
    await route.fallback();
  });
  await openCard(page);
  await reschedule(page);
  await (await take(1)).answer();
  await slots;
  await expect(heading(page)).toHaveText('預約已改期');
  await expect(card(page)).toHaveText(/1月15日.*15:00/);
  await expectCalendar(page, LATER);
  release();
  await expect(page.locator('#booking-lookup-status')).toContainText(
    '預約已改期'
  );
});

test.describe('結果不明', () => {
  const lost = { status: 503, code: 'SERVICE_UNAVAILABLE' };
  const FIRST = '2027-01-13T07:00:00.000Z';
  for (const [name, act] of [
    ['改期', reschedule],
    ['取消', cancel]
  ] as const)
    test(`${name}：先收起「加入 Google 日曆」和提醒；再查到同一個時間就放回來`, async ({
      page
    }) => {
      const { take } = await complete(page);
      await expectCalendar(page, FIRST);
      await openCard(page);
      await act(page);
      await (await take(1)).answer(lost);
      await expect(google(page)).toBeHidden();
      await expect(reminder(page)).toBeHidden();
      await expect(heading(page)).toHaveText('預約已建立');
      await expect(card(page)).toHaveText(FIRST_TEXT);
      await (
        await searchAgain(page, { id: MINE, startsAt: FIRST })
      )();
      await expectCalendar(page, FIRST);
      await expect(heading(page)).toHaveText('預約已建立');
    });

  test('查詢讀到新的時間：照新的時間放回來', async ({ page }) => {
    const { take } = await complete(page);
    await openCard(page);
    await reschedule(page);
    await (await take(1)).answer(lost);
    await expect(google(page)).toBeHidden();
    await (
      await searchAgain(page, { id: MINE, startsAt: LATER })
    )();
    await expect(heading(page)).toHaveText('預約已改期');
    await expect(card(page)).toHaveText(/1月15日.*15:00/);
    await expectCalendar(page, LATER);
  });

  test('結果不明之前就送出的查詢，不能當作確認', async ({ page }) => {
    const { take } = await complete(page);
    await openCard(page);
    await reschedule(page);
    const { answer } = await take(1);
    const found = await searchAgain(page, { id: MINE, startsAt: FIRST });
    await answer(lost);
    await expect(google(page)).toBeHidden();
    await found();
    await settled(page);
    await expect(google(page)).toBeHidden();
  });

  test('斷線後按「重試」成功：照新的時間放回來', async ({ page }) => {
    await complete(page);
    let calls = 0;
    await page.route(/\/v1\/bookings\/[^/]+\/reschedule$/, async (route) => {
      calls += 1;
      if (calls === 1) return route.abort('connectionreset');
      await route.fulfill({
        json: { appointmentId: MINE, status: 'confirmed', startsAt: LATER }
      });
    });
    await openCard(page);
    await reschedule(page);
    await expect(google(page)).toBeHidden();
    await page
      .locator('#booking-lookup-status')
      .getByRole('button', { name: '重試' })
      .click();
    await expect(heading(page)).toHaveText('預約已改期');
    await expectCalendar(page, LATER);
  });

  test('收起來再約下一筆：新的完成頁照樣有「加入 Google 日曆」', async ({
    page
  }) => {
    const { take } = await complete(page);
    await openCard(page);
    await reschedule(page);
    await (await take(1)).answer(lost);
    await expect(google(page)).toBeHidden();
    await press(page.locator('#booking-management-close'));
    await press(page.locator('#book-another'));
    await toReturnForm(page, press);
    await press(page.locator('#confirm-patient-booking'));
    await expect(heading(page)).toBeVisible();
    await expectCalendar(page, FIRST);
  });

  for (const [name, reply] of [
    ['時段被約走', { status: 409, code: 'CONFLICT' }],
    ['不能在網路上改', { status: 400, code: 'VALIDATION_FAILED' }],
    ['操作太快（確定沒有送到）', { status: 429, code: 'RATE_LIMITED' }]
  ] as const)
    test(`明確失敗不收：${name}`, async ({ page }) => {
      const { take } = await complete(page);
      await openCard(page);
      await reschedule(page);
      await (await take(1)).answer(reply);
      await expect(page.locator('#booking-lookup-status')).toHaveAttribute(
        'data-state',
        'error'
      );
      await settled(page);
      await expect(heading(page)).toHaveText('預約已建立');
      await expectCalendar(page, FIRST);
    });
});

const FIRST = '2027-01-13T07:00:00.000Z';
const LOST = { status: 503, code: 'SERVICE_UNAVAILABLE' };
const REFUSED = { status: 409, code: 'CONFLICT' };
const says = (what: string) =>
  `還不確定有沒有${what}。請按「重試」，不會重複；離開了請來電 02-2577-1314。`;
const lookupStatus = (page: Page) => page.locator('#booking-lookup-status');
const retry = (page: Page) =>
  press(lookupStatus(page).getByRole('button', { name: '重試' }));

// 先送出的那一次（A）晚回來。規則：晚送出、而且真的換過內容的，不被早送出的蓋掉；
// 查詢只讀到原本的時間時，A 還是算數。唯一例外是取消成功：取消了就不能再改，不看先後
// 一律換成「預約已取消」，時間寫完成頁上最新的那個。
test.describe('先送出的晚回來：後來發生的事 × 最後的結果', () => {
  type Look = {
    title: string;
    text: RegExp;
    /** 加入 Google 日曆的時間；沒有就是不給加。 */
    calendar?: string;
  };
  const CREATED: Look = {
    title: '預約已建立',
    text: FIRST_TEXT,
    calendar: FIRST
  };
  const TO_LATER: Look = {
    title: '預約已改期',
    text: /^2027年1月15日 星期五\s*15:00$/,
    calendar: LATER
  };
  const TO_LATEST: Look = {
    title: '預約已改期',
    text: /^2027年1月16日 星期六\s*16:00$/,
    calendar: LATEST
  };
  const CANCELLED: Look = {
    title: '預約已取消',
    text: /^2027年1月13日 星期三\s*15:00\s*已取消$/
  };
  const LATEST_CANCELLED: Look = {
    title: '預約已取消',
    text: /^2027年1月16日 星期六\s*16:00\s*已取消$/
  };

  async function expectLook(page: Page, look: Look) {
    await expect(heading(page)).toHaveText(look.title);
    await expect(card(page)).toHaveText(look.text);
    if (look.calendar === undefined) {
      await expect(google(page)).toBeHidden();
      await expect(reminder(page)).toBeHidden();
    } else await expectCalendar(page, look.calendar);
  }
  const look = async (
    page: Page,
    found: { startsAt: string; status?: string }
  ) => (await searchAgain(page, { id: MINE, ...found }))();

  for (const [first, act, done] of [
    ['改期', reschedule, TO_LATER],
    ['取消', cancel, CANCELLED]
  ] as const) {
    /** `after`：事情發生之後的完成頁。`counts`：A 的結果還算不算數。 */
    const events: {
      name: string;
      run: (
        page: Page,
        take: (count: number) => Promise<Sent>
      ) => Promise<void>;
      after: Look;
      counts: boolean;
    }[] = [
      {
        name: '沒有別的事',
        run: () => Promise.resolve(),
        after: CREATED,
        counts: true
      },
      {
        name: '查詢讀到同一個時間',
        run: (page) => look(page, { startsAt: FIRST }),
        after: CREATED,
        counts: true
      },
      {
        name: first === '改期' ? '查詢讀到改好的時間' : '查詢讀到已取消',
        run: (page) =>
          look(
            page,
            first === '改期'
              ? { startsAt: LATER }
              : { startsAt: FIRST, status: 'cancelled' }
          ),
        after: done,
        counts: false
      },
      {
        name: '查詢讀到別的時間',
        run: (page) => look(page, { startsAt: LATEST }),
        after: TO_LATEST,
        counts: false
      },
      {
        name: '後來的改期成功',
        run: async (page, take) => {
          await look(page, { startsAt: FIRST });
          await reschedule(page);
          await (await take(2)).answer({ startsAt: LATEST });
        },
        after: TO_LATEST,
        counts: false
      },
      {
        name: '後來的改期結果不明，再查詢確認',
        run: async (page, take) => {
          await look(page, { startsAt: FIRST });
          await reschedule(page);
          await (await take(2)).answer(LOST);
          await expect(google(page)).toBeHidden();
          await look(page, { startsAt: LATEST });
        },
        after: TO_LATEST,
        counts: false
      }
    ];
    for (const { name, run, after, counts } of events)
      for (const [result, reply, look] of [
        ['成功', {}, done],
        ['503', LOST, { ...CREATED, calendar: undefined }],
        ['明確拒絕', REFUSED, CREATED],
        ['200 但內容斷掉', { cut: true }, { ...CREATED, calendar: undefined }]
      ] as const)
        test(`${first}還沒回來，${name}，${first}最後${result}`, async ({
          page
        }) => {
          const { take } = await complete(page);
          await openCard(page);
          await act(page);
          const { answer } = await take(1);
          await run(page, take);
          await expectLook(page, after);
          await answer(reply);
          await settled(page);
          const cancelled = first === '取消' && result === '成功';
          await expectLook(
            page,
            counts
              ? look
              : cancelled && after === TO_LATEST
                ? LATEST_CANCELLED
                : after
          );
        });

    // 查詢只確認了後來那一次沒有改成；更早的這一次還沒有答覆，成功了照樣算數。
    test(`${first}還沒回來，後來的改期結果不明，查詢讀到同一個時間，${first}最後成功`, async ({
      page
    }) => {
      const { take } = await complete(page);
      await openCard(page);
      await act(page);
      const { answer } = await take(1);
      await look(page, { startsAt: FIRST });
      await reschedule(page, press, 'first');
      await (await take(2)).answer(LOST);
      await expect(google(page)).toBeHidden();
      await look(page, { startsAt: FIRST });
      await expectLook(page, CREATED);
      await answer();
      await settled(page);
      await expectLook(page, done);
    });

    test(`${first}結果不明，更早就送出的查詢才讀到新的時間：照新的時間放回來`, async ({
      page
    }) => {
      const { take } = await complete(page);
      await openCard(page);
      await act(page);
      const { answer } = await take(1);
      const found = await searchAgain(page, { id: MINE, startsAt: LATEST });
      await answer(LOST);
      await expect(google(page)).toBeHidden();
      await found();
      await expectLook(page, TO_LATEST);
    });
  }

  test('取消成功之後，更晚送出的改期才回來：仍然是已取消', async ({ page }) => {
    const { take } = await complete(page);
    await openCard(page);
    await cancel(page);
    const first = await take(1);
    await look(page, { startsAt: FIRST });
    await reschedule(page);
    const second = await take(2);
    await first.answer();
    await expectLook(page, CANCELLED);
    await second.answer({ startsAt: LATEST });
    await settled(page);
    await expectLook(page, CANCELLED);
  });
});

test.describe('結果不明之後再送', () => {
  for (const [name, act, refused] of [
    ['改期', reschedule, { ...REFUSED, reason: 'SLOT_TAKEN' }],
    ['取消', cancel, { status: 403, code: 'AUTHORIZATION_DENIED' }]
  ] as const) {
    test(`${name}按「重試」得到明確拒絕：那一次沒有改成，日曆按鈕放回來`, async ({
      page
    }) => {
      const { take, sent } = await complete(page);
      await openCard(page);
      await act(page);
      await (await take(1)).answer(LOST);
      await expect(google(page)).toBeHidden();
      await retry(page);
      await (await take(2)).answer(refused);
      expect(sent[1]!.key).toBe(sent[0]!.key);
      await expectCalendar(page, FIRST);
      await expect(heading(page)).toHaveText('預約已建立');
    });

    // 伺服器不說原因的拒絕：那一次可能做成了，之後又被診所改過。
    test(`${name}按「重試」只得到「資料變了」：完成頁的時間仍然不確定，不放回來`, async ({
      page
    }) => {
      const { take, sent } = await complete(page);
      await openCard(page);
      await act(page);
      await (await take(1)).answer(LOST);
      await expect(google(page)).toBeHidden();
      await retry(page);
      await (await take(2)).answer(REFUSED);
      expect(sent[1]!.key).toBe(sent[0]!.key);
      await expect(lookupStatus(page)).toContainText('請來電');
      await settled(page);
      await expect(google(page)).toBeHidden();
      await expect(reminder(page)).toBeHidden();
    });

    test(`${name}回 200 但內容斷掉：和逾時一樣說，「重試」還是同一個請求`, async ({
      page
    }) => {
      const { take, sent } = await complete(page);
      await openCard(page);
      await act(page);
      await (await take(1)).answer({ cut: true });
      await expect(lookupStatus(page)).toContainText(
        `還不確定有沒有${name === '取消' ? '取消成' : '改成'}。請按「重試」，不會重複；離開了請來電 02-2577-1314。`
      );
      await expect(google(page)).toBeHidden();
      await retry(page);
      await (await take(2)).answer();
      expect(sent[1]!.key).toBe(sent[0]!.key);
      await expect(heading(page)).toHaveText(`預約已${name}`);
    });
  }

  for (const [name, reply] of [
    ['操作太快（確定沒有送到）', { status: 429, code: 'RATE_LIMITED' }],
    ['還是不明', LOST],
    ['身分過期', { status: 401, code: 'AUTHENTICATION_REQUIRED' }]
  ] as const)
    test(`按「重試」得到「${name}」：前一次仍然不明，不放回來`, async ({
      page
    }) => {
      const { take } = await complete(page);
      await openCard(page);
      await reschedule(page);
      await (await take(1)).answer(LOST);
      await expect(google(page)).toBeHidden();
      await retry(page);
      await (await take(2)).answer(reply);
      await settled(page);
      await expect(google(page)).toBeHidden();
    });

  test('改選別的時段被拒絕、再選回原來的也被拒絕：都不是同一個請求，不放回來', async ({
    page
  }) => {
    const { take, sent } = await complete(page);
    await openCard(page);
    await reschedule(page);
    await (await take(1)).answer(LOST);
    await expect(google(page)).toBeHidden();
    await reschedule(page, press, 'first');
    await (await take(2)).answer(REFUSED);
    await settled(page);
    await expect(google(page)).toBeHidden();
    await reschedule(page);
    await (await take(3)).answer(REFUSED);
    await settled(page);
    expect(new Set(sent.map(({ key }) => key)).size).toBe(3);
    await expect(google(page)).toBeHidden();
  });

  test('超過五分鐘的「重試」又不明，再重試被拒絕：最早那一次仍然不明，不放回來', async ({
    page
  }) => {
    const { take, sent } = await complete(page);
    await openCard(page);
    await reschedule(page);
    await (await take(1)).answer(LOST);
    await expect(google(page)).toBeHidden();
    await page.clock.setFixedTime(new Date(Date.parse(NOW) + 301_000));
    await retry(page);
    await (await take(2)).answer(LOST);
    await expect(lookupStatus(page)).toHaveAttribute('data-state', 'error');
    await retry(page);
    await (await take(3)).answer(REFUSED);
    await settled(page);
    expect(sent[1]!.key).not.toBe(sent[0]!.key);
    expect(sent[2]!.key).toBe(sent[1]!.key);
    await expect(google(page)).toBeHidden();
    await expect(reminder(page)).toBeHidden();
  });

  test('超過五分鐘才按「重試」：是新的請求，被拒絕也不放回來', async ({
    page
  }) => {
    const { take, sent } = await complete(page);
    await openCard(page);
    await reschedule(page);
    await (await take(1)).answer(LOST);
    await expect(google(page)).toBeHidden();
    await page.clock.setFixedTime(new Date(Date.parse(NOW) + 301_000));
    await retry(page);
    await (await take(2)).answer(REFUSED);
    await settled(page);
    expect(sent[1]!.key).not.toBe(sent[0]!.key);
    await expect(google(page)).toBeHidden();
  });
});

// OWNER-ANSWERS-2026-12-28：不知道有沒有做成時，說不確定；重試不會做兩次。
test.describe('查詢視窗：取消與改期結果不明', () => {
  const ACTIONS = [
    ['改期', reschedule, '改成', '預約已改期，請以新的時間為準。'],
    ['取消', cancel, '取消成', '預約已取消。']
  ] as const;
  /** 診所那邊現在的樣子；回傳被問了幾次。 */
  async function nowAtClinic(
    page: Page,
    /** 數字是狀態碼；文字是回 200 時照原樣送出的內容。 */
    booking: () => object | number | string
  ) {
    const asked: string[] = [];
    await page.route(`**/v1/bookings/${MINE}`, (route) => {
      asked.push(route.request().url());
      const answer = booking();
      if (typeof answer === 'string')
        return route.fulfill({ contentType: 'application/json', body: answer });
      return typeof answer === 'number'
        ? route.fulfill({
            status: answer,
            json: { error: { code: 'SERVICE_UNAVAILABLE' } }
          })
        : route.fulfill({
            json: {
              appointmentId: MINE,
              bookingKind: 'follow_up',
              status: 'confirmed',
              startsAt: FIRST,
              ...answer
            }
          });
    });
    return asked;
  }
  /** 第一次改期選的那一格。 */
  const chosen = (page: Page) =>
    page
      .waitForRequest(/\/reschedule$/)
      .then(
        (request) =>
          (request.postDataJSON() as { targetSlotId: string }).targetSlotId
      );

  test('改期不明，接著按取消卻確定沒送到：不叫人按「重試」去確認改期', async ({
    page
  }) => {
    const { take } = await complete(page);
    await openCard(page);
    await reschedule(page);
    await (await take(1)).answer(LOST);
    await expect(lookupStatus(page)).toContainText(says('改成'));
    await press(dialog(page).getByRole('button', { name: '返回' }));
    await cancel(page);
    await (await take(2)).answer({ status: 429, code: 'RATE_LIMITED' });
    await expect(lookupStatus(page)).toContainText('操作過於頻繁');
    await expect(lookupStatus(page)).not.toContainText('還不確定');
  });

  test('取消不明，重新查詢看到現在的樣子之後，不再說還不確定', async ({
    page
  }) => {
    const { take } = await complete(page);
    await openCard(page);
    await cancel(page);
    await (await take(1)).answer(LOST);
    await expect(lookupStatus(page)).toContainText(says('取消成'));
    const found = await searchAgain(page, { id: MINE, startsAt: FIRST });
    await found();
    await cancel(page);
    await (await take(2)).answer({ status: 429, code: 'RATE_LIMITED' });
    await expect(lookupStatus(page)).toContainText('操作過於頻繁');
    await expect(lookupStatus(page)).not.toContainText('還不確定');
  });

  // OWNER-ANSWERS-2026-12-28：診所先改過的，客人按取消或改期不做，說現在是什麼。
  for (const [name, act] of ACTIONS) {
    test(`${name}：診所剛改過時間，說新的時間，卡片和完成頁一起換`, async ({
      page
    }) => {
      const { take, sent } = await complete(page);
      await openCard(page);
      await act(page);
      const press1 = await take(1);
      expect(press1.seen).toEqual({
        slotId: expect.any(String) as string,
        status: 'confirmed'
      });
      const text = '這筆預約剛改過，現在是 1月15日 15:00。請看過再決定。';
      await nowAtClinic(page, () => ({
        startsAt: LATER,
        slotId: 'slot_follow_up_20270115_1500'
      }));
      await press1.answer({
        status: 409,
        code: 'CONFLICT',
        reason: 'APPOINTMENT_CHANGED',
        message: text
      });
      await expect(lookupStatus(page)).toHaveText(text);
      await expect(page.locator('.booking-lookup-card')).toContainText(
        /1月15日.*15:00/
      );
      await expect(card(page)).toContainText(/1月15日.*15:00/);
      await expectCalendar(page, LATER);
      // 看過再按：帶的是新的時段。
      await cancel(page);
      const press2 = await take(2);
      expect(press2.seen).toEqual({
        slotId: 'slot_follow_up_20270115_1500',
        status: 'confirmed'
      });
      await press2.answer();
      await expect(lookupStatus(page)).toHaveText('預約已取消。');
      expect(sent).toHaveLength(2);
    });

    test(`${name}：診所剛改過，補讀卡住也很快就說，不用等到逾時`, async ({
      page
    }) => {
      const { take } = await complete(page);
      await openCard(page);
      await act(page);
      const press1 = await take(1);
      await page.route(`**/v1/bookings/${MINE}`, () => {});
      const text = '這筆預約剛改過，現在是 1月15日 15:00。請看過再決定。';
      await press1.answer({
        status: 409,
        code: 'CONFLICT',
        reason: 'APPOINTMENT_CHANGED',
        message: text
      });
      await expect(lookupStatus(page)).toHaveText(text, { timeout: 8_000 });
    });

    test(`${name}：診所已經取消，說已經取消，不能再按`, async ({ page }) => {
      const { take } = await complete(page);
      await openCard(page);
      await act(page);
      await nowAtClinic(page, () => ({ status: 'cancelled' }));
      await (
        await take(1)
      ).answer({
        status: 409,
        code: 'CONFLICT',
        reason: 'APPOINTMENT_CHANGED',
        message: '這筆預約已經取消了。'
      });
      await expect(lookupStatus(page)).toHaveText('這筆預約已經取消了。');
      await expect(page.locator('[data-managed-cancel]')).toHaveCount(0);
      await expect(heading(page)).toHaveText('預約已取消');
      await expect(google(page)).toBeHidden();
    });
  }

  test('診所暫停線上預約時取消、改期：說暫停和電話，不說不確定', async ({
    page
  }) => {
    const { take } = await complete(page);
    await openCard(page);
    await cancel(page);
    await (await take(1)).answer(PAUSED);
    await expect(lookupStatus(page)).toContainText(PAUSED.message!);
    await reschedule(page);
    await (await take(2)).answer(PAUSED);
    await expect(lookupStatus(page)).toContainText(PAUSED.message!);
    await expect(page.locator('main')).not.toContainText('不確定');
    await expect(lookupStatus(page)).not.toContainText('不確定');
  });

  test('取消與查詢的次數用完：說要等幾分鐘，急的話可以打電話', async ({
    page
  }) => {
    const limited = {
      status: 429,
      code: 'RATE_LIMITED',
      message: '操作過於頻繁，請 12 分鐘後再試。'
    };
    const says = '操作過於頻繁，請 12 分鐘後再試，或來電 02-2577-1314。';
    const { take } = await complete(page);
    await openCard(page);
    await cancel(page);
    await (await take(1)).answer(limited);
    await expect(lookupStatus(page)).toContainText(says);
    await openBooking(page);
    await page.route('**/v1/return-lookup', (route) =>
      route.fulfill({
        status: 429,
        json: { error: { code: limited.code, message: limited.message } }
      })
    );
    await press(page.locator('#booking-management-open'));
    await fillLookup(page);
    await expect(lookupStatus(page)).toContainText(says);
  });

  // 中間做過別的動作，原本那一次就換了識別碼：再送只會撞到自己。先看現在的樣子。
  test('改期不明、改選別的也不明，五分鐘內再選回第一個：已經改成就照實說', async ({
    page
  }) => {
    const { take, sent } = await complete(page);
    await openCard(page);
    const target = chosen(page);
    await reschedule(page);
    await (await take(1)).answer(LOST);
    await expect(lookupStatus(page)).toContainText(says('改成'));
    const slotId = await target;
    await reschedule(page, press, 'first');
    await (await take(2)).answer(LOST);
    await expect(lookupStatus(page)).toContainText(says('改成'));
    const asked = await nowAtClinic(page, () => ({ slotId, startsAt: LATER }));
    await reschedule(page);
    await expect(lookupStatus(page)).toHaveText(
      '預約已改期，請以新的時間為準。'
    );
    expect(asked).toHaveLength(1);
    expect(sent).toHaveLength(2);
    await expectCalendar(page, LATER);
  });

  test('取消不明，按改期沒成功，五分鐘內再按取消：已經取消就照實說', async ({
    page
  }) => {
    const { take, sent } = await complete(page);
    await openCard(page);
    await cancel(page);
    await (await take(1)).answer(LOST);
    await expect(lookupStatus(page)).toContainText(says('取消成'));
    await reschedule(page);
    await (await take(2)).answer(REFUSED);
    await settled(page);
    const asked = await nowAtClinic(page, () => ({ status: 'cancelled' }));
    await press(dialog(page).getByRole('button', { name: '返回' }));
    await cancel(page);
    await expect(lookupStatus(page)).toHaveText('預約已取消。');
    expect(asked).toHaveLength(1);
    expect(sent).toHaveLength(2);
    await expect(heading(page)).toHaveText('預約已取消');
  });

  for (const [name, act, what, done] of ACTIONS) {
    for (const [broken, content] of [
      ['空的', ''],
      ['斷在一半', `{"appointmentId":"${MINE}","status":"conf`],
      ['沒有狀態', `{"appointmentId":"${MINE}"}`]
    ] as const)
      test(`${name}：隔六分鐘按「重試」，現在的樣子回了成功但內容${broken}：仍然不確定，還能再試`, async ({
        page
      }) => {
        const { take, sent } = await complete(page);
        await openCard(page);
        await act(page);
        await (await take(1)).answer(LOST);
        let readable = false;
        const asked = await nowAtClinic(page, () => (readable ? {} : content));
        await page.clock.setFixedTime(new Date(Date.parse(NOW) + 360_000));
        await retry(page);
        await expect.poll(() => asked.length).toBeGreaterThan(0);
        await settled(page);
        await expect(lookupStatus(page)).toContainText(says(what));
        expect(sent).toHaveLength(1);
        readable = true;
        await retry(page);
        await (await take(2)).answer();
        await expect(lookupStatus(page)).toHaveText(done);
      });

    test(`${name}：說不確定，「重試」是同一個請求`, async ({ page }) => {
      const { take, sent } = await complete(page);
      await openCard(page);
      await act(page);
      await (await take(1)).answer(LOST);
      await expect(lookupStatus(page)).toContainText(says(what));
      // 這一次確定沒送到，前一次仍然不明。
      await retry(page);
      await (await take(2)).answer({ status: 429, code: 'RATE_LIMITED' });
      await expect(lookupStatus(page)).toContainText(says(what));
      await retry(page);
      await (await take(3)).answer();
      await expect(lookupStatus(page)).toHaveText(done);
      expect(new Set(sent.map(({ key }) => key)).size).toBe(1);
    });

    test(`${name}：第一次就確定沒送到，照原本的句子`, async ({ page }) => {
      const { take } = await complete(page);
      await openCard(page);
      await act(page);
      await (await take(1)).answer({ status: 429, code: 'RATE_LIMITED' });
      await expect(lookupStatus(page)).toContainText('操作過於頻繁');
      await expect(lookupStatus(page)).not.toContainText('還不確定');
    });

    test(`${name}：隔六分鐘才按「重試」，診所其實做好了就照實說，不再送一次`, async ({
      page
    }) => {
      const { take, sent } = await complete(page);
      await openCard(page);
      const target = name === '改期' ? chosen(page) : undefined;
      await act(page);
      await (await take(1)).answer(LOST);
      await expect(lookupStatus(page)).toContainText(says(what));
      const slotId = await target;
      const asked = await nowAtClinic(page, () =>
        slotId === undefined
          ? { status: 'cancelled' }
          : { slotId, startsAt: LATER }
      );
      await page.clock.setFixedTime(new Date(Date.parse(NOW) + 360_000));
      await retry(page);
      await expect(lookupStatus(page)).toHaveText(done);
      expect(asked).toHaveLength(1);
      expect(sent).toHaveLength(1);
      await expect(heading(page)).toHaveText(`預約已${name}`);
    });

    test(`${name}：隔六分鐘才按「重試」，還沒做成就再送一次；看不到現在的樣子就不送`, async ({
      page
    }) => {
      const { take, sent } = await complete(page);
      await openCard(page);
      await act(page);
      await (await take(1)).answer(LOST);
      let reachable = false;
      const asked = await nowAtClinic(page, () => (reachable ? {} : 503));
      await page.clock.setFixedTime(new Date(Date.parse(NOW) + 360_000));
      await retry(page);
      // 讀取自己會再試一次；兩次都不行，仍然是不確定，也沒有送出新的請求。
      await expect.poll(() => asked.length).toBe(2);
      await expect(lookupStatus(page)).toContainText(says(what));
      expect(sent).toHaveLength(1);
      reachable = true;
      await retry(page);
      await (await take(2)).answer();
      expect(asked).toHaveLength(3);
      await expect(lookupStatus(page)).toHaveText(done);
    });
  }
});

// 伺服器已經答了，就先告訴客人；時段表和日曆按鈕在背後補。
test.describe('時段重讀卡住時，先說結果', () => {
  const SOON = { timeout: 5_000 };
  /** 之後的時段讀取：一直不回，或回 500；`release` 讓卡住的回來。 */
  async function slotsStuck(page: Page, how: '不回' | '回 500') {
    const waiting: (() => Promise<void>)[] = [];
    await page.route(/\/v1\/slots/, (route) => {
      if (how === '回 500')
        return route.fulfill({
          status: 500,
          json: { error: { code: 'INTERNAL_ERROR' } }
        });
      waiting.push(() => route.fallback());
      return undefined;
    });
    return async () => {
      await expect.poll(() => waiting.length).toBeGreaterThan(0);
      for (const answer of waiting.splice(0)) await answer();
    };
  }
  async function toSubmit(page: Page, posts?: Answer[]) {
    await openBooking(page, {
      slots: openSlots('2027-01-13', 30),
      ...(posts === undefined ? {} : { posts })
    });
    await toReturnForm(page, press);
  }

  for (const how of ['不回', '回 500'] as const)
    test(`約成了、時段重讀${how}：馬上看到「預約已建立」與日期時間`, async ({
      page
    }) => {
      await toSubmit(page);
      await slotsStuck(page, how);
      await press(page.locator('#confirm-patient-booking'));
      await expect(heading(page)).toHaveText('預約已建立', SOON);
      await expect(heading(page)).toBeVisible();
      await expect(card(page)).toContainText(FIRST_TEXT);
      await expectCalendar(page, FIRST);
      await settled(page);
      await expect(heading(page)).toBeVisible();
      await expect(page.locator('body')).not.toContainText('沒約到');
    });

  test('約成後重讀失敗，看過完成頁才幫其他人預約：說時段讀不到', async ({
    page
  }) => {
    await toSubmit(page);
    let reads = 0;
    page.on('response', (response) => {
      if (/\/v1\/slots/.test(response.url())) reads += 1;
    });
    await slotsStuck(page, '回 500');
    await press(page.locator('#confirm-patient-booking'));
    await expect(heading(page)).toHaveText('預約已建立', SOON);
    // 自動再試一次也失敗了，客人還在完成頁。
    await expect.poll(() => reads).toBe(2);
    await settled(page);
    await press(page.locator('#book-another'));
    await press(page.locator('#patient-services [data-service]').first());
    await expect(page.locator('#patient-slots')).toContainText(
      '現在讀不到可以約的時間'
    );
  });

  test('日曆模組晚到：完成頁先出來，按鈕補上時下面的按鈕不動', async ({
    page
  }) => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(/calendar-export[^/]*\.js/, async (route) => {
      await held;
      await route.fallback();
    });
    await toSubmit(page);
    await press(page.locator('#confirm-patient-booking'));
    await expect(heading(page)).toBeVisible({ timeout: 2_000 });
    await expect(google(page)).toBeHidden();
    const below = page.locator('#book-another');
    const before = await below.boundingBox();
    release();
    await expectCalendar(page, FIRST);
    expect(await below.boundingBox()).toEqual(before);
  });

  test('時段被約走：馬上說，那一格先拿掉；重讀回來也不蓋掉這一句', async ({
    page
  }) => {
    await toSubmit(page, [{ status: 409, code: 'CONFLICT' }]);
    await page.route('**/v1/bookings', (route) =>
      route.fulfill({
        status: 409,
        json: { error: { code: 'CONFLICT', reason: 'SLOT_TAKEN' } }
      })
    );
    const release = await slotsStuck(page, '不回');
    await press(page.locator('#confirm-patient-booking'));
    const said = page.locator('#patient-read-status');
    const text = '沒約到：這個時段不能約了，請選別的。';
    await expect(said).toHaveText(text, SOON);
    const lost = page.locator(
      '[data-patient-slot="slot_follow_up_20270113_1500"]'
    );
    await expect(
      page.locator('#patient-slots [data-patient-slot]')
    ).not.toHaveCount(0);
    await expect(lost).toHaveCount(0);
    await release();
    await settled(page);
    await expect(said).toHaveText(text);
  });

  test('時段被約走、客人先選了別格：重讀這時才失敗，選好的還在', async ({
    page
  }) => {
    await toSubmit(page);
    await page.route('**/v1/bookings', (route) =>
      route.fulfill({
        status: 409,
        json: { error: { code: 'CONFLICT', reason: 'SLOT_TAKEN' } }
      })
    );
    let fail = () => {};
    const held = new Promise<void>((resolve) => (fail = resolve));
    let failed = 0;
    await page.route(/\/v1\/slots/, async (route) => {
      await held;
      await route.fulfill({
        status: 400,
        json: { error: { code: 'VALIDATION_FAILED' } }
      });
      failed += 1;
    });
    await press(page.locator('#confirm-patient-booking'));
    await press(page.locator('#patient-slots [data-patient-slot]').first());
    const picked = page.locator('#booking-confirmation-summary');
    await expect(picked).toContainText('1月13日');
    const text = await picked.textContent();
    fail();
    await expect.poll(() => failed).toBeGreaterThan(0);
    await settled(page);
    await expect(picked).toHaveText(text!);
    await expect(page.locator('#booking-slot-gone')).toBeHidden();
  });

  test('改期成了、時段重讀不回：查詢視窗馬上說改好了', async ({ page }) => {
    const { take } = await complete(page);
    await openCard(page);
    await slotsStuck(page, '不回');
    await reschedule(page);
    await (await take(1)).answer();
    await expect(lookupStatus(page)).toHaveText(
      '預約已改期，請以新的時間為準。',
      SOON
    );
    await expect(page.locator('.booking-lookup-card')).toContainText(
      /1月15日.*15:00/
    );
  });

  test('改期的時段被約走、時段重讀不回：查詢視窗馬上說', async ({ page }) => {
    const { take } = await complete(page);
    await openCard(page);
    await slotsStuck(page, '不回');
    await reschedule(page);
    await (
      await take(1)
    ).answer({ status: 409, code: 'CONFLICT', reason: 'SLOT_TAKEN' });
    await expect(lookupStatus(page)).toContainText('這個時段不能約了', SOON);
  });
});

// 1092 審查：時段一直沒讀到、背景重讀、日曆按鈕載不到時，客人還能做的事都要對。
test.describe('時段沒讀到或剛換新時，畫面照樣能用', () => {
  const close = (page: Page) =>
    press(page.locator('#booking-management-close'));
  const again = (page: Page) =>
    page.getByRole('main').getByRole('button', { name: '重試', exact: true });

  /** 一打開就讀不到時段與門診時間，其他照常；`recover` 之後讀得到。 */
  async function openUnread(page: Page) {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const { reads } = await openBooking(page, { failReads: true });
    await expect(page.locator('main')).toContainText('現在讀不到可以約的時間');
    reads.fail = false;
    let down = true;
    await page.route(/\/v1\/(?:slots|schedule)/, (route) =>
      down
        ? route.fulfill({
            status: 503,
            json: { error: { code: 'SERVICE_UNAVAILABLE' } }
          })
        : route.fallback()
    );
    await page.route('**/v1/bookings?range=*', (route) =>
      route.fulfill({ json: { appointments: [] } })
    );
    return { errors, recover: () => (down = false) };
  }
  const findBooking = async (page: Page) => {
    await press(page.locator('#booking-management-open'));
    await fillLookup(page);
    await expect(lookupStatus(page)).toHaveText('找到 1 筆預約。');
  };
  const cancelAnswers = (page: Page, how: 'cancelled' | 401) =>
    page.route('**/v1/bookings/*/cancel', (route) =>
      route.fulfill(
        how === 401
          ? {
              status: 401,
              json: { error: { code: 'AUTHENTICATION_REQUIRED' } }
            }
          : {
              json: {
                appointmentId: 'appointment_synthetic_0042',
                status: 'cancelled'
              }
            }
      )
    );

  test('時段沒讀到時取消：說已取消，之後「重試」與再查詢都照常', async ({
    page
  }) => {
    const { errors, recover } = await openUnread(page);
    await cancelAnswers(page, 'cancelled');
    await findBooking(page);
    await cancel(page);
    await expect(lookupStatus(page)).toHaveText('預約已取消。');
    await expect(page.locator('.booking-lookup-card')).toContainText('已取消');
    await expect(page.locator('[data-managed-cancel]')).toHaveCount(0);
    // 背景又讀了一次、還是沒讀到，畫面不能壞掉。
    await settled(page);
    await close(page);
    recover();
    await press(again(page));
    await press(page.locator('#patient-services [data-service]').first());
    await expect(
      page.locator('#patient-slots [data-patient-slot]')
    ).not.toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test('時段沒讀到時不能改期；讀到之後改得成', async ({ page }) => {
    const { errors, recover } = await openUnread(page);
    await findBooking(page);
    await expect(page.locator('[data-managed-reschedule]')).toHaveCount(0);
    await close(page);
    recover();
    await press(again(page));
    await expect(page.locator('#patient-status')).toContainText('已重新載入');
    await press(page.locator('#booking-management-open'));
    await reschedule(page);
    await expect(lookupStatus(page)).toHaveText(
      '預約已改期，請以新的時間為準。'
    );
    expect(errors).toEqual([]);
  });

  test('時段沒讀到時，可以約回診的人改約初診：回到第一步，不會壞掉', async ({
    page
  }) => {
    const { errors } = await openUnread(page);
    await page.route('**/v1/return-lookup', (route) =>
      route.fulfill({
        json: {
          outcome: 'schedule',
          sessionId: 'return_session_unread',
          maskedName: '測○甲',
          expiresAt: new Date(Date.parse(NOW) + 900_000).toISOString()
        }
      })
    );
    await press(page.locator('#booking-management-open'));
    await fillLookup(page);
    await press(page.locator('[data-return-book]'));
    await settled(page);
    if (await dialog(page).isVisible()) await close(page);
    await press(page.locator('#booking-initial-again'));
    await expect(page.locator('[data-booking-step="1"]')).toBeVisible();
    expect(errors).toEqual([]);
  });

  test('時段沒讀到時取消、先關掉視窗才發現查詢過期：照說過期，不會壞掉', async ({
    page
  }) => {
    const { errors } = await openUnread(page);
    let answer = () => {};
    const held = new Promise<void>((resolve) => (answer = resolve));
    await page.route('**/v1/bookings/*/cancel', async (route) => {
      await held;
      await route.fulfill({
        status: 401,
        json: { error: { code: 'AUTHENTICATION_REQUIRED' } }
      });
    });
    await findBooking(page);
    await cancel(page);
    await close(page);
    answer();
    await expect(page.locator('#patient-status')).toContainText(
      '過太久了，請重新查詢。'
    );
    expect(errors).toEqual([]);
  });

  test('改期成了、時段重讀完才解鎖：焦點不再移一次，按鈕可以按', async ({
    page
  }) => {
    const { take } = await complete(page);
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(/\/v1\/slots/, async (route) => {
      await held;
      await route.fallback();
    });
    await openCard(page);
    await reschedule(page);
    await page.evaluate(() => {
      const seen: string[] = [];
      Object.assign(window, { focusSeen: seen });
      document.addEventListener('focusin', (event) => {
        const target = event.target as HTMLElement;
        if (target.matches('.booking-lookup-card')) seen.push('card');
      });
    });
    await (await take(1)).answer();
    await expect(lookupStatus(page)).toHaveText(
      '預約已改期，請以新的時間為準。'
    );
    await expect(page.locator('.booking-lookup-card')).toBeFocused();
    await expect(page.locator('[data-managed-cancel]')).toBeDisabled();
    release();
    await expect(page.locator('[data-managed-cancel]')).toBeEnabled();
    await expect(page.locator('[data-managed-reschedule]')).toBeEnabled();
    await settled(page);
    await expect(page.locator('.booking-lookup-card')).toBeFocused();
    expect(
      await page.evaluate(
        () => (window as unknown as { focusSeen: string[] }).focusSeen
      )
    ).toEqual(['card']);
  });

  test('改期的時段被約走、同一天另一格也沒了：再點那一天就是新的清單', async ({
    page
  }) => {
    const { take } = await complete(page);
    await openCard(page);
    await press(page.locator('[data-managed-reschedule]'));
    const day = page.locator(
      '.booking-lookup-card [data-slot-date="2027-01-14"]'
    );
    await press(day);
    const offered = page.locator('.booking-lookup-card [data-target-slot]');
    await expect(offered).toHaveCount(3);
    // 重讀回來時，那一天只剩 17:00。
    const gone = /slot_follow_up_20270114_1[56]00/;
    let reread = 0;
    await page.route(/\/v1\/slots/, async (route) => {
      reread += 1;
      await route.fulfill({
        json: {
          slots: openSlots('2027-01-13', 30).map((slot) => ({
            ...slot,
            available: !gone.test(slot.slotId)
          }))
        }
      });
    });
    await press(offered.first());
    await press(page.getByRole('button', { name: '確認改期' }));
    await (
      await take(1)
    ).answer({ status: 409, code: 'CONFLICT', reason: 'SLOT_TAKEN' });
    await expect(lookupStatus(page)).toContainText('這個時段不能約了');
    await expect.poll(() => reread).toBeGreaterThan(0);
    await settled(page);
    await press(day);
    await expect(offered).toHaveCount(1);
    await expect(offered).toHaveAttribute(
      'data-target-slot',
      'slot_follow_up_20270114_1700'
    );
  });

  test('改期的時段被約走：重讀回來清單自己換新，看到的那一天和焦點都在原位', async ({
    page
  }) => {
    const { take } = await complete(page);
    await openCard(page);
    await press(page.locator('[data-managed-reschedule]'));
    const day = page.locator(
      '.booking-lookup-card [data-slot-date="2027-01-14"]'
    );
    await press(day);
    const offered = page.locator('.booking-lookup-card [data-target-slot]');
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(/\/v1\/slots/, async (route) => {
      await held;
      await route.fulfill({
        json: {
          slots: openSlots('2027-01-13', 30).map((slot) => ({
            ...slot,
            available: !/20270114_1[56]00/.test(slot.slotId)
          }))
        }
      });
    });
    await press(offered.first());
    await press(page.getByRole('button', { name: '確認改期' }));
    await (
      await take(1)
    ).answer({ status: 409, code: 'CONFLICT', reason: 'SLOT_TAKEN' });
    await expect(lookupStatus(page)).toContainText('這個時段不能約了');
    // 剛被約走的那一格已經拿掉；另一格要等重讀回來才知道。
    await expect(offered).toHaveCount(2);
    await day.focus();
    release();
    await expect(offered).toHaveCount(1);
    await expect(offered).toHaveAttribute(
      'data-target-slot',
      'slot_follow_up_20270114_1700'
    );
    await expect(day).toHaveAttribute('aria-selected', 'true');
    await expect(day).toBeFocused();
    await expect(lookupStatus(page)).toContainText('這個時段不能約了');
  });

  test('改選的那一格也被約走了：重讀回來就說要重選', async ({ page }) => {
    await openBooking(page, { slots: openSlots('2027-01-13', 30) });
    await toReturnForm(page, press);
    await page.route('**/v1/bookings', (route) =>
      route.fulfill({
        status: 409,
        json: { error: { code: 'CONFLICT', reason: 'SLOT_TAKEN' } }
      })
    );
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(/\/v1\/slots/, async (route) => {
      await held;
      await route.fulfill({
        json: {
          slots: openSlots('2027-01-13', 30).map((slot) => ({
            ...slot,
            available: !/20270113_1[56]00/.test(slot.slotId)
          }))
        }
      });
    });
    await press(page.locator('#confirm-patient-booking'));
    await expect(page.locator('#patient-read-status')).toContainText(
      '這個時段不能約了'
    );
    await press(
      page.locator('[data-patient-slot="slot_follow_up_20270113_1600"]')
    );
    await expect(page.locator('#booking-confirmation-summary')).toContainText(
      '16:00'
    );
    release();
    await expect(page.locator('#booking-slot-gone')).toBeVisible();
    await expect(page.locator('#booking-slot-gone-text')).toHaveText(
      '這個時段被約走或過期了，請重選。'
    );
  });

  for (const how of ['載不到', '一直不回來'] as const)
    test(`日曆按鈕${how}：請客人自己記下，下面的按鈕不動`, async ({ page }) => {
      let fail = () => {};
      const held = new Promise<void>((resolve) => (fail = resolve));
      await page.route(/calendar-export[^/]*\.js/, async (route) => {
        await held;
        await route.abort();
      });
      await openBooking(page, { slots: openSlots('2027-01-13', 30) });
      await toReturnForm(page, press);
      await press(page.locator('#confirm-patient-booking'));
      await expect(heading(page)).toBeVisible();
      const below = page.locator('#book-another');
      const before = await below.boundingBox();
      if (how === '載不到') fail();
      await expect(page.locator('#booking-complete-reminder')).toHaveText(
        '行事曆目前無法加入，請自行記下預約時間。',
        { timeout: 15_000 }
      );
      await expect(google(page)).toBeHidden();
      expect(await below.boundingBox()).toEqual(before);
    });
});

// 客人查詢、取消、改期時：不知道結果的一直看得到，畫面說的和伺服器一樣。
test.describe('查詢、取消與改期的畫面', () => {
  const close = (page: Page) =>
    press(page.locator('#booking-management-close'));
  const retryIn = (box: Locator) =>
    box.getByRole('button', { name: '重試', exact: true });

  for (const [name, act, word, done] of [
    ['取消', cancel, '取消成', '預約已取消。'],
    ['改期', reschedule, '改成', '預約已改期，請以新的時間為準。']
  ] as const) {
    test(`${name}結果不明，關掉視窗再打開：那一句和「重試」都還在`, async ({
      page
    }) => {
      const { take, sent } = await complete(page);
      await openCard(page);
      await act(page);
      await (await take(1)).answer(LOST);
      await expect(lookupStatus(page)).toContainText(says(word));
      await close(page);
      await openCard(page);
      await expect(lookupStatus(page)).toContainText(says(word));
      await press(retryIn(lookupStatus(page)));
      await (await take(2)).answer();
      await expect(lookupStatus(page)).toHaveText(done);
      expect(sent[1]!.key).toBe(sent[0]!.key);
      // 有結果了：關掉再開不會又冒出來。
      await close(page);
      await openCard(page);
      await expect(dialog(page)).not.toContainText('不確定');
    });

    test(`${name}送出後先關掉視窗才知道結果不明：頁面上看得到那一句，旁邊就有「重試」`, async ({
      page
    }) => {
      const { take } = await complete(page);
      await openCard(page);
      await act(page);
      const lost = await take(1);
      await close(page);
      await lost.answer(LOST);
      const status = page.locator('#patient-status');
      await expect(status).toContainText(says(word));
      await expect(status).toBeInViewport();
      await press(retryIn(status));
      await expect(dialog(page)).toBeVisible();
      await (await take(2)).answer();
      await expect(lookupStatus(page)).toHaveText(done);
      await close(page);
      await expect(page.locator('main')).not.toContainText('不確定');
    });
  }

  test('查詢本身的錯誤，關掉視窗就清掉', async ({ page }) => {
    await openBooking(page);
    await press(page.locator('#booking-management-open'));
    await press(page.locator('#booking-lookup-form button[type="submit"]'));
    await expect(lookupStatus(page)).toHaveText('請填寫聯絡電話。');
    await close(page);
    await press(page.locator('#booking-management-open'));
    await expect(lookupStatus(page)).toBeHidden();
  });

  /** 一打開就讀不到時段與門診時間；其他的照常。回傳的函式讓它們恢復。 */
  async function openWithoutSlots(page: Page) {
    const { reads } = await openBooking(page, { failReads: true });
    await expect(page.locator('main')).toContainText('現在讀不到可以約的時間');
    reads.fail = false;
    let down = true;
    await page.route(/\/v1\/(?:slots|schedule)/, (route) =>
      down
        ? route.fulfill({
            status: 503,
            json: { error: { code: 'SERVICE_UNAVAILABLE' } }
          })
        : route.fallback()
    );
    return () => (down = false);
  }

  test('時段一直沒讀到時取消，之後「重試」和再查詢都照常', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const recover = await openWithoutSlots(page);
    await page.route('**/v1/bookings?range=*', (route) =>
      route.fulfill({ json: { appointments: [] } })
    );
    await page.route(/\/v1\/bookings\/[^/]+\/cancel$/, (route) =>
      route.fulfill({
        json: {
          appointmentId: 'appointment_synthetic_0042',
          status: 'cancelled'
        }
      })
    );
    await press(page.locator('#booking-management-open'));
    await fillLookup(page);
    // 先取消會失去名額：讀不到時段就請他打電話。
    const reading = page.locator('.booking-lookup-card');
    await expect(reading).toContainText(
      '現在讀不到時段。先別取消，請來電 02-2577-1314。'
    );
    await expect(reading.locator('a[href="tel:+886225771314"]')).toBeVisible();
    await cancel(page);
    await expect(lookupStatus(page)).toHaveText('預約已取消。');
    await settled(page);
    await close(page);
    recover();
    await press(
      page.getByRole('main').getByRole('button', { name: '重試', exact: true })
    );
    await press(page.locator('#patient-services [data-service]').first());
    await expect(
      page.locator('#patient-slots [data-patient-slot]')
    ).not.toHaveCount(0);
    await press(page.locator('#booking-management-open'));
    await press(page.locator('[data-lookup-again]'));
    await fillLookup(page);
    await expect(lookupStatus(page)).toHaveText('找到 1 筆預約。');
    expect(errors).toEqual([]);
  });

  test('生日打全形數字，照樣查得到；初診的生日也一樣', async ({ page }) => {
    const { sent } = await openBooking(page);
    const asked = page.waitForRequest('**/v1/return-lookup');
    await press(page.locator('#booking-management-open'));
    await page.locator('#booking-lookup-phone').fill('0912345678');
    await page.locator('#booking-lookup-birth-month').fill('５');
    await page.locator('#booking-lookup-birth-day').fill('２０');
    await press(page.locator('#booking-lookup-form button[type="submit"]'));
    expect((await asked).postDataJSON()).toMatchObject({
      birthDate: '--05-20'
    });
    await close(page);
    await press(page.locator('[data-booking-type="initial"]'));
    await press(page.locator('#patient-services [data-service]').first());
    await press(page.locator('#patient-slots [data-patient-slot]').first());
    await page.locator('#patient-name').fill('測試患者甲');
    await chooseNationality(page, 'domestic', press);
    await page.locator('#patient-phone').fill('0912345678');
    await page.locator('#patient-birth-month').fill('０５');
    await page.locator('#patient-birth-day').fill('２０');
    await press(page.locator('#synthetic-confirmation'));
    await press(page.locator('#confirm-patient-booking'));
    await expect(heading(page)).toHaveText('預約已建立');
    expect(sent[0]).toMatchObject({ intake: { birthDate: '--05-20' } });
  });

  for (const [name, answer, shows] of [
    ['診所取消了', { status: 'cancelled' }, '預約已取消'],
    ['還在', { status: 'confirmed' }, '預約已建立'],
    ['讀不到', undefined, '預約已建立']
  ] as const)
    test(`再查一次變成可以約回診，完成頁那一筆${name}：寫「${shows}」`, async ({
      page
    }) => {
      await complete(page);
      let reads = 0;
      await page.route(`**/v1/bookings/${MINE}`, (route) => {
        reads += 1;
        return answer === undefined
          ? route.fulfill({
              status: 403,
              json: { error: { code: 'AUTHORIZATION_DENIED' } }
            })
          : route.fulfill({
              json: { appointmentId: MINE, startsAt: FIRST, ...answer }
            });
      });
      await openCard(page);
      await press(page.locator('[data-lookup-again]'));
      await fillLookup(page);
      await expect(lookupStatus(page)).toHaveText('找到您的回診資料。');
      await expect.poll(() => reads).toBeGreaterThan(0);
      await settled(page);
      await close(page);
      await expect(heading(page)).toHaveText(shows);
      await expect(card(page)).toContainText(FIRST_TEXT);
    });

  test('回診送出結果不明，查到那一筆之後：下一次漏填不再說前一次不確定', async ({
    page
  }) => {
    await openBooking(page, {
      posts: [{ status: 503, code: 'SERVICE_UNAVAILABLE' }]
    });
    await toReturnForm(page, press);
    await press(page.locator('#confirm-patient-booking'));
    await expect(page.locator('#patient-submit-status')).toContainText(
      '還不確定有沒有約成'
    );
    await press(page.locator('#booking-management-open'));
    await page.route('**/v1/return-lookup', (route) =>
      route.fulfill({
        json: {
          outcome: 'existing',
          sessionId: 'return_session_found',
          appointmentId: 'appointment_synthetic_0042',
          startsAt: FIRST,
          expiresAt: new Date(Date.parse(NOW) + 900_000).toISOString()
        }
      })
    );
    await fillLookup(page);
    await expect(lookupStatus(page)).toHaveText('找到 1 筆預約。');
    await close(page);
    await press(page.locator('#patient-services [data-service]').first());
    await press(page.locator('#patient-slots [data-patient-slot]').first());
    await press(page.locator('#confirm-patient-booking'));
    const said = page.locator('#patient-submit-status');
    await expect(said).toContainText('還沒送出');
    await expect(said).not.toContainText('不確定');
  });

  test('正在約初診，查詢過期了：自己打的資料和時段都還在', async ({ page }) => {
    await openBooking(page);
    await press(page.locator('[data-booking-type="initial"]'));
    await press(page.locator('#patient-services [data-service]').first());
    await press(page.locator('#patient-slots [data-patient-slot]').first());
    await page.locator('#patient-name').fill('測試患者乙');
    await page.locator('#patient-phone').fill('0987654321');
    await page.locator('#patient-birth-month').fill('07');
    await page.locator('#patient-birth-day').fill('08');
    await page.locator('#patient-note').fill('合成備註');
    const chosen = await page
      .locator('#booking-confirmation-summary')
      .innerText();
    await page.route(/\/v1\/bookings\/[^/]+\/cancel$/, (route) =>
      route.fulfill({
        status: 401,
        json: { error: { code: 'AUTHENTICATION_REQUIRED' } }
      })
    );
    await press(page.locator('#booking-management-open'));
    await fillLookup(page);
    await cancel(page);
    await expect(lookupStatus(page)).toHaveText('過太久了，請重新查詢。');
    await close(page);
    await expect(page.locator('[data-booking-step="3"]')).toBeVisible();
    await expect(page.locator('#booking-confirmation-summary')).toHaveText(
      chosen,
      { useInnerText: true }
    );
    for (const [id, value] of [
      ['patient-name', '測試患者乙'],
      ['patient-phone', '0987654321'],
      ['patient-birth-month', '07'],
      ['patient-birth-day', '08'],
      ['patient-note', '合成備註']
    ])
      await expect(page.locator(`#${id}`)).toHaveValue(value!);
  });
});

// 答覆是成功、內容卻讀不出來：不知道有沒有預約，不能叫客人以為自己沒約。
test.describe('查詢回了成功，內容卻讀不出來', () => {
  const FOUND = {
    outcome: 'existing',
    sessionId: 'return_session_broken',
    appointmentId: MINE,
    startsAt: FIRST,
    maskedName: '測○甲',
    expiresAt: new Date(Date.parse(NOW) + 900_000).toISOString()
  };
  const BOOKING = {
    appointmentId: MINE,
    status: 'confirmed',
    startsAt: FIRST,
    bookingKind: 'follow_up',
    slotId: 'slot_follow_up_20270113_1500'
  };
  const cut = (value: object) => JSON.stringify(value).slice(0, -20);
  for (const [name, lookup, detail] of [
    ['查詢的答覆是空的', '', undefined],
    ['查詢的答覆斷在一半', cut(FOUND), undefined],
    ['查詢的答覆少了內容', '{"outcome":"existing"}', undefined],
    [
      '查詢的答覆看不懂',
      JSON.stringify({ ...FOUND, outcome: 'something_new' }),
      undefined
    ],
    ['那一筆是空的', JSON.stringify(FOUND), ''],
    ['那一筆斷在一半', JSON.stringify(FOUND), cut(BOOKING)],
    [
      '那一筆少了時間',
      JSON.stringify(FOUND),
      JSON.stringify({ ...BOOKING, startsAt: undefined })
    ]
  ] as const)
    test(`${name}：說現在讀不到，不說找不到；再查一次就查得到`, async ({
      page
    }) => {
      await complete(page);
      await openCard(page);
      let broken = true;
      const send = (whole: object, part: string | undefined) => ({
        contentType: 'application/json',
        body: broken && part !== undefined ? part : JSON.stringify(whole)
      });
      await page.route('**/v1/return-lookup', (route) =>
        route.fulfill(send(FOUND, lookup))
      );
      await page.route(`**/v1/bookings/${MINE}`, (route) =>
        route.fulfill(send(BOOKING, detail))
      );
      await press(page.locator('[data-lookup-again]'));
      await fillLookup(page, press);
      await expect(lookupStatus(page)).toContainText(
        '服務暫時無法使用，請稍後再試。'
      );
      await expect(lookupStatus(page)).not.toContainText('找不到');
      broken = false;
      await fillLookup(page, press);
      await expect(lookupStatus(page)).toContainText('找到 1 筆預約');
    });
});

test('建立預約回了成功、內容卻斷掉：說結果還不確定，「重試」是同一個請求', async ({
  page
}) => {
  await openBooking(page, { slots: openSlots('2027-01-13', 30) });
  await toReturnForm(page);
  const keys: string[] = [];
  await page.route('**/v1/bookings', async (route) => {
    keys.push(
      (route.request().postDataJSON() as { idempotencyKey: string })
        .idempotencyKey
    );
    if (keys.length > 1) return route.fallback();
    await route.fulfill({
      status: 201,
      contentType: 'application/json',
      body: '{"appointmentId":"appoint'
    });
  });
  await page.locator('#confirm-patient-booking').click();
  const status = page.locator('#patient-submit-status');
  await expect(status).toHaveAttribute('data-state', 'error');
  await status.getByRole('button', { name: '重試' }).click();
  await expect(heading(page)).toHaveText('預約已建立');
  expect(keys[1]).toBe(keys[0]);
});

// OWNER-ANSWERS-2026-12-28：不是診所提供的網址不能預約。把那個網址整個轉到本機建好的
// 檔案；任何送出都記下來。

async function openAt(page: Page, origin: string) {
  const local = String(test.info().project.use.baseURL);
  const calls: string[] = [];
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith('/v1/')) {
      calls.push(`${route.request().method()} ${url.pathname}`);
      return route.fulfill({
        status: 503,
        json: { error: { code: 'SERVICE_UNAVAILABLE' } }
      });
    }
    try {
      await route.fulfill({
        response: await route.fetch({
          url: `${local}${url.pathname}${url.search}`,
          maxRetries: 2
        })
      });
    } catch (error) {
      // 測試結束時還在路上的檔案。
      if (!/disposed|closed|Test ended|ECONNRESET/.test(String(error)))
        throw error;
    }
  });
  await page.goto(`${origin}/booking`);
  return calls;
}

for (const width of [390, 1280])
  test(`不認得的網址：只說不能預約，電話可以點（${width}px）`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 844 });
    const calls = await openAt(
      page,
      'https://beauessence-clinic-stg-c1a01.firebaseapp.com'
    );
    const said = page.getByRole('heading', { level: 1 });
    await expect(said).toHaveText(
      '這個網址不能預約，請改用診所提供的網址，或來電 02-2577-1314。'
    );
    await expect(
      said.getByRole('link', { name: '02-2577-1314' })
    ).toHaveAttribute('href', 'tel:+886225771314');
    await expect(page.locator('#patient-booking-app')).toBeHidden();
    await expect(page.locator('#booking-management-open')).toBeHidden();
    await expect(page.locator('.patient-notice')).toBeHidden();
    await expect(page.locator('.booking-loading')).toBeHidden();
    // 別的分頁動到這台瀏覽器的示範資料，也不會把流程叫出來。
    await page.evaluate(
      (key) => window.dispatchEvent(new StorageEvent('storage', { key })),
      storageKey
    );
    await expect(page.locator('#patient-booking-app')).toBeHidden();
    expect(calls).toEqual([]);
    expect(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth
      )
    ).toBeLessThanOrEqual(0);
  });

test('診所的網址照常去問診所，不會被擋', async ({ page }) => {
  const calls = await openAt(
    page,
    'https://beauessence-clinic-stg-c1a01.web.app'
  );
  await expect(page.locator('#patient-booking-app')).toBeVisible();
  await expect.poll(() => calls).toContain('GET /v1/slots');
  await expect(page.locator('#booking-fallback')).toBeHidden();
});
