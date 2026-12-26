import type { Locator, Page } from '@playwright/test';

import {
  initialState,
  storageKey
} from '../../apps/web/public/modules/state-schema.js';
import { ownFace } from './support/ink';
import { linesOf } from './support/line-breaks';
import { paintedContrast } from './support/painted-contrast';
import {
  chooseNationality,
  createPatientInitialBooking,
  expandReschedule,
  fillBirthDate,
  lookupBooking,
  makeLatestBookingSelfCancellable,
  openPatientRescheduleControls,
  pickRescheduleSlot
} from './support/patient';
import { expect, test } from './support/test';
import { doubleText } from './support/text-size';

// 客人預約頁 PATIENT-BOOKING-2026-12-25（決策登記簿）：沒有時段、讀不到時段、送不出去時
// 說什麼、按鈕怎麼排，國籍的位置，月曆與查詢改期視窗。電話、姓名、編號都是合成值。

const PHONE = 'tel:+886225771314';
const NOW = '2027-01-06T14:05:00+08:00';
const PHONES = [
  [320, 568],
  [390, 664]
] as const;

type Slot = {
  slotId: string;
  kind: string;
  startsAt: string;
  available: boolean;
};
type Answer = { status: number; code: string };

/** 開診日（週三到週六）每天各一批時段；`skip` 可以拿掉某一天。 */
function openSlots(
  from: string,
  days: number,
  skip: (day: string) => boolean = () => false
): Slot[] {
  const start = Date.parse(`${from}T00:00:00Z`);
  return Array.from({ length: days }, (_, index) =>
    new Date(start + index * 86_400_000).toISOString().slice(0, 10)
  )
    .filter((day) => {
      const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
      return weekday >= 3 && weekday <= 6 && !skip(day);
    })
    .flatMap((day) =>
      ['15:00', '16:00', '17:00'].flatMap((time) =>
        ['initial', 'follow_up'].map((kind) => ({
          slotId: `slot_${kind}_${day}_${time}`.replace(/[-:]/g, ''),
          kind,
          startsAt: new Date(`${day}T${time}:00+08:00`).toISOString(),
          available: true
        }))
      )
    );
}

/** 線上模式的假 API：`posts` 依序回答每次送出，用完就建立成功。 */
async function openBooking(
  page: Page,
  {
    now = NOW,
    slots = openSlots('2027-01-06', 60),
    failReads = false,
    posts = []
  }: {
    now?: string;
    slots?: Slot[];
    failReads?: boolean;
    posts?: Answer[];
  } = {}
) {
  const booked = {
    appointmentId: 'appointment_synthetic_0042',
    status: 'confirmed',
    startsAt: '2027-01-14T07:00:00.000Z',
    endsAt: '2027-01-14T07:30:00.000Z',
    bookingKind: 'follow_up',
    slotId: 'slot_follow_up_20270114_1500'
  };
  const pending = [...posts];
  const sent: Record<string, unknown>[] = [];
  const reads = { fail: failReads };
  await page.clock.setFixedTime(new Date(now));
  await page.route('**/v1/**', (route) => {
    const { pathname } = new URL(route.request().url());
    const post = route.request().method() === 'POST';
    const error = (status: number, code: string) =>
      route.fulfill({ status, json: { error: { code } } });
    if (reads.fail) return error(503, 'SERVICE_UNAVAILABLE');
    if (pathname === '/v1/slots') return route.fulfill({ json: { slots } });
    if (pathname === '/v1/schedule')
      return route.fulfill({
        json: {
          publishedVersion: 1,
          publishedAt: '2026-12-01T00:00:00.000Z',
          schedule: initialState().schedule
        }
      });
    if (pathname === '/v1/return-lookup')
      return route.fulfill({
        json: {
          outcome: 'existing',
          sessionId: 'return_session_synthetic',
          appointmentId: booked.appointmentId,
          startsAt: booked.startsAt,
          maskedName: '測○甲',
          expiresAt: new Date(Date.parse(now) + 900_000).toISOString()
        }
      });
    if (pathname === `/v1/bookings/${booked.appointmentId}`)
      return route.fulfill({ json: booked });
    const moved = /^\/v1\/bookings\/([^/]+)\/reschedule$/.exec(pathname);
    if (moved !== null) {
      const slotId = route.request().postDataJSON().targetSlotId as string;
      const { startsAt } = slots.find((slot) => slot.slotId === slotId)!;
      return route.fulfill({
        json: { appointmentId: moved[1], status: 'confirmed', startsAt }
      });
    }
    if (pathname === '/v1/bookings' && post) {
      sent.push(route.request().postDataJSON());
      const answer = pending.shift();
      if (answer !== undefined) return error(answer.status, answer.code);
      const { slotId } = route.request().postDataJSON() as { slotId: string };
      const startsAt = slots.find((slot) => slot.slotId === slotId)!.startsAt;
      return route.fulfill({
        status: 201,
        json: {
          appointmentId: 'appointment_synthetic_0099',
          status: 'confirmed',
          startsAt,
          endsAt: new Date(Date.parse(startsAt) + 1_800_000).toISOString()
        }
      });
    }
    return error(404, 'NOT_FOUND');
  });
  await page.goto('/booking?internalTestBooking=1');
  return { sent, reads };
}

async function toSlots(page: Page) {
  await page.locator('[data-booking-type="initial"]').click();
  await page.locator('#patient-services [data-service]').first().click();
  await expect(page.locator('[data-booking-step="2"]')).toBeVisible();
}
async function toForm(page: Page) {
  await toSlots(page);
  await page.locator('[data-patient-slot]').first().click();
  await expect(page.locator('[data-booking-step="3"]')).toBeVisible();
}
async function send(page: Page) {
  await toForm(page);
  await page.locator('#patient-name').fill('測試患者甲');
  await chooseNationality(page);
  await page.locator('#patient-phone').fill('0912345678');
  await fillBirthDate(page, { month: '05', day: '20' });
  await page.locator('#synthetic-confirmation').check();
  await page.locator('#confirm-patient-booking').click();
}
async function lookup(page: Page) {
  await page.locator('#booking-management-open').click();
  await fillLookup(page);
  await expect(page.locator('.booking-lookup-card')).toBeVisible();
}
async function fillLookup(page: Page) {
  await page.locator('#booking-lookup-phone').fill('0912345678');
  await page.locator('#booking-lookup-birth-month').fill('05');
  await page.locator('#booking-lookup-birth-day').fill('20');
  await page.locator('#booking-lookup-form button[type="submit"]').click();
}
/** 查到醫師請他回診、還沒約的客人，按到第三步。 */
async function toReturnForm(page: Page) {
  await page.route('**/v1/return-lookup', (route) =>
    route.fulfill({
      json: {
        outcome: 'schedule',
        sessionId: 'return_session_synthetic',
        maskedName: '測○甲',
        expiresAt: new Date(Date.parse(NOW) + 900_000).toISOString()
      }
    })
  );
  await page.locator('[data-booking-type="follow_up"]').click();
  await fillLookup(page);
  await page.locator('[data-return-book]').click();
  await page.locator('[data-patient-slot]').first().click();
  await expect(page.locator('[data-booking-step="3"]')).toBeVisible();
}
/** 別的分頁動過資料：這一頁會重讀。 */
const reread = (page: Page) =>
  page.evaluate(
    (key) => window.dispatchEvent(new StorageEvent('storage', { key })),
    storageKey
  );
/** 這幾個字畫在幾行上。 */
const rowsOf = (target: Locator, words: string) =>
  target.evaluate((node, text) => {
    // 不斷行的空白也算空白。
    const at = node.textContent.replaceAll('\u00a0', ' ').indexOf(text);
    if (at < 0) throw new Error(`找不到「${text}」`);
    const range = document.createRange();
    const tops = new Set<number>();
    let seen = 0;
    const walk = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) {
      const { length } = walk.currentNode as Text;
      const from = Math.max(at - seen, 0);
      const to = Math.min(at + text.length - seen, length);
      if (from < to) {
        range.setStart(walk.currentNode, from);
        range.setEnd(walk.currentNode, to);
        for (const rect of range.getClientRects())
          if (rect.width > 0) tops.add(Math.round(rect.top));
      }
      seen += length;
    }
    return tops.size;
  }, words);
const overflow = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
/** 主要按鈕是淡彩漸層；次要的沒有。 */
const isPrimary = async (page: Page, selector: string) =>
  (await page.locator(selector).evaluate(ownFace)) !== 'none';

test.describe('沒有時段、讀不到時段', () => {
  for (const [width, height] of PHONES)
    test(`${width}px 沒有時段：說一次，下面就是打電話`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await openBooking(page, { slots: [] });
      await toSlots(page);
      const step = page.locator('[data-booking-step="2"]');
      await expect(step).toContainText('目前沒有可以約的時間，請來電');
      expect((await step.innerText()).match(/沒有/g)).toHaveLength(1);
      // 只在逗號後面換行。
      for (const wide of [width, 360, 375, 412]) {
        await page.setViewportSize({ width: wide, height });
        const title = step.getByText('請來電');
        expect(await rowsOf(title, '請來電')).toBe(1);
        if (wide >= 375)
          expect(await rowsOf(title, '沒有可以約的時間，')).toBe(1);
      }
      await page.setViewportSize({ width, height });
      const call = page.locator(`#patient-slots a[href="${PHONE}"]`);
      await expect(call).toHaveText('打電話 02-2577-1314');
      await expect(call).toBeInViewport({ ratio: 1 });
      expect((await call.boundingBox())!.height).toBeGreaterThanOrEqual(56);
    });

  test('讀不到：標題、怎麼辦、重試、打電話由上而下，文字 200% 也不橫捲', async ({
    page
  }) => {
    await page.setViewportSize({ width: 390, height: 664 });
    await openBooking(page, { failReads: true });
    const box = page.locator('#patient-status');
    await expect(box.locator('strong')).toHaveText('現在讀不到可以約的時間');
    await expect(box.locator('p')).toHaveText(
      '請按「重試」，或直接打電話給我們。'
    );
    const retry = box.getByRole('button', { name: '重試' });
    const call = box.locator(`a[href="${PHONE}"]`);
    await expect(call).toHaveText('打電話 02-2577-1314');
    const measure = async () => ({
      outer: (await box.boundingBox())!,
      retry: (await retry.boundingBox())!,
      call: (await call.boundingBox())!
    });
    const { outer, ...buttons } = await measure();
    for (const button of [buttons.retry, buttons.call]) {
      expect(button.height).toBeGreaterThanOrEqual(56);
      expect(button.width).toBeGreaterThan(outer.width * 0.85);
    }
    expect(buttons.call.y).toBeGreaterThan(
      buttons.retry.y + buttons.retry.height
    );
    expect(await isPrimary(page, '#patient-status .inline-retry')).toBe(true);
    expect(await isPrimary(page, `#patient-status a[href="${PHONE}"]`)).toBe(
      false
    );
    // 讀不到只說一次。
    expect(
      (await page.locator('main').innerText()).match(/讀不到|無法/g)
    ).toHaveLength(1);
    await doubleText(page);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
  });

  test('第二步讀不到，回到第一步一樣有「重試」和「打電話」', async ({
    page
  }) => {
    const { reads } = await openBooking(page);
    await toSlots(page);
    reads.fail = true;
    await reread(page);
    await expect(page.locator('#patient-read-status')).toContainText('讀不到');
    await page.locator('[data-booking-back="1"]').click();
    const box = page.locator('#patient-status');
    await expect(box.locator(`a[href="${PHONE}"]`)).toBeVisible();
    // 選項這時按不動，原因要在畫面裡，也不能蓋住選項。
    for (const viewport of [
      { width: 375, height: 700 },
      { width: 1280, height: 800 }
    ]) {
      await page.setViewportSize(viewport);
      await expect(box.getByRole('button', { name: '重試' })).toBeInViewport({
        ratio: 1
      });
      const [notice, panel] = await Promise.all([
        box.boundingBox(),
        page.locator('[data-booking-step="1"]').boundingBox()
      ]);
      expect(notice!.y + notice!.height).toBeLessThanOrEqual(panel!.y);
    }
    reads.fail = false;
    await box.getByRole('button', { name: '重試' }).click();
    await expect(box).toContainText('已重新載入');
  });

  test('沒有網路：請客人連上再重試', async ({ page, context }) => {
    await openBooking(page);
    await expect(page.locator('#patient-status')).toContainText('已載入');
    await context.setOffline(true);
    await reread(page);
    await expect(page.locator('#patient-status p')).toHaveText(
      '目前沒有網路，連上後再按「重試」。'
    );
    await context.setOffline(false);
  });
});

// 詞和電話號碼整個一起換行；放大到自己一行都放不下時才折開，不能伸到隔壁欄或畫面外。
for (const width of [320, 375, 1024, 1280])
  test(`${width}px 文字 200%：門診時間、地址與電話不超出自己的框`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await openBooking(page, { slots: [] });
    await expect(page.locator('#patient-status')).toContainText('已載入');
    await doubleText(page);
    const outside = () =>
      page
        .locator(
          '.keep-phrase:visible, .phone-number:visible, .booking-facts strong ~ span:visible'
        )
        .evaluateAll((nodes) =>
          nodes
            .map((node) => {
              const box = node.closest('li, a, strong, p, label')!;
              // 量字畫到哪裡，不量框：資訊卡的框跟著欄寬縮，字卻伸到隔壁格。
              const text = document.createRange();
              text.selectNodeContents(node);
              return [
                node.textContent.trim(),
                Math.round(
                  text.getBoundingClientRect().right -
                    box.getBoundingClientRect().right
                )
              ] as const;
            })
            .filter(([, over]) => over > 0)
        );
    expect(await outside()).toEqual([]);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await toSlots(page);
    await expect(page.locator('#patient-slots')).toContainText('請來電');
    expect(await outside()).toEqual([]);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
  });

for (const width of [1024, 1280])
  test(`${width}px：頁尾電話與隱私權政策放大到 200% 也不拆行，「（免付費）」不拆行`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await openBooking(page);
    await expect(page.locator('#patient-status')).toContainText('已載入');
    expect(await linesOf(page, '.booking-facts', '（免付費）')).toBe(1);
    await doubleText(page);
    for (const phrase of [
      '02-2577-1314',
      '0800-000-913',
      '（免付費）',
      '隱私權政策'
    ])
      expect(await linesOf(page, '.booking-footer__grid', phrase), phrase).toBe(
        1
      );
    for (const phrase of [
      '02-2577-1314',
      '0800-000-913',
      '（免付費）',
      '10:00–18:00',
      '12:00–20:00'
    ])
      expect(await linesOf(page, '.booking-facts', phrase), phrase).toBe(1);
    // 字和框線之間還有留白。
    const gaps = await page
      .locator('.booking-footer__grid a')
      .evaluateAll((links) =>
        links.map((link) => {
          const text = document.createRange();
          text.selectNodeContents(link);
          const [box, words] = [
            link.getBoundingClientRect(),
            text.getBoundingClientRect()
          ];
          return Math.min(words.left - box.left, box.right - words.right);
        })
      );
    expect(gaps).toHaveLength(3);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(8);
  });

test('手機 375 寬與電腦的查詢視窗：詞不從中間拆開', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await openBooking(page);
  await page.locator('#booking-management-open').click();
  expect(
    await linesOf(page, '#booking-lookup-guidance', '這裡只查得到回診；')
  ).toBe(1);
  await page.locator('#booking-management-close').click();
  await page.locator('[data-booking-type="initial"]').click();
  await expect(page.locator('.booking-service-hint')).toBeVisible();
  for (const phrase of ['健保門診。', '自費項目', '由醫師說明。'])
    expect(await linesOf(page, '.booking-service-hint', phrase), phrase).toBe(
      1
    );
  await page.locator('#patient-services [data-service]').first().click();
  await page.locator('[data-patient-slot]').first().click();
  await page.locator('#confirm-patient-booking').click();
  for (const [scope, phrase] of [
    ['#patient-note-hint', '看診時再說。'],
    ['#patient-note-hint', '健康資料'],
    ['#synthetic-confirmation-text', '填寫的資料'],
    ['#synthetic-confirmation-text', '測試伺服器'],
    ['#synthetic-confirmation-error', '測試伺服器'],
    ['#patient-submit-status', '請看欄位下面的提示']
  ] as const)
    expect(await linesOf(page, scope, phrase), phrase).toBe(1);
  // 沒勾的紅字在那一句下面自己一列，不跟它左右擠成兩條細柱。
  const [text, error] = await Promise.all(
    ['text', 'error'].map((part) =>
      page.locator(`#synthetic-confirmation-${part}`).boundingBox()
    )
  );
  expect(error!.y).toBeGreaterThanOrEqual(text!.y + text!.height);
  expect(error!.width).toBeGreaterThan(180);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.locator('#booking-management-open').click();
  for (const phrase of ['只查得到回診', '初診請來電'])
    expect(
      await linesOf(page, '#booking-lookup-guidance', phrase),
      phrase
    ).toBe(1);
});

test.describe('送出沒有成功', () => {
  const status = '#patient-submit-status';

  test('第一次送出就被限速（429）：預約確定沒建立，請稍後再試', async ({
    page
  }) => {
    await openBooking(page, { posts: [{ status: 429, code: 'RATE_LIMITED' }] });
    await send(page);
    await expect(page.locator(status)).toContainText('請稍後再試');
    await expect(page.locator(status)).toContainText('未送出預約');
    await expect(page.locator(status)).not.toContainText('不確定');
  });

  test('被限速後重新整理，選好的時段還在', async ({ page }) => {
    await openBooking(page, { posts: [{ status: 429, code: 'RATE_LIMITED' }] });
    await send(page);
    await expect(page.locator(status)).toContainText('未送出預約');
    const chosen = await page
      .locator('#booking-confirmation-summary')
      .innerText();
    await page.reload();
    await expect(page.locator('[data-booking-step="3"]')).toBeVisible();
    await expect(page.locator('#booking-confirmation-summary')).toHaveText(
      chosen,
      { useInnerText: true }
    );
    await expect(page.locator('main')).not.toContainText('還不確定');
  });

  test('前一次結果不明，再試才被限速：仍然照結果不明說', async ({ page }) => {
    const { sent } = await openBooking(page, {
      posts: [
        { status: 503, code: 'SERVICE_UNAVAILABLE' },
        { status: 429, code: 'RATE_LIMITED' }
      ]
    });
    await send(page);
    await expect(page.locator(status)).toContainText('還不確定有沒有約成');
    await page.locator(status).getByRole('button', { name: '重試' }).click();
    await expect(page.locator('#confirm-patient-booking')).toBeEnabled();
    await expect(page.locator(status)).toContainText('還不確定有沒有約成');
    await expect(page.locator(status)).not.toContainText('未送出預約');
    // 三次送的是同一份（同一把防重複的鑰匙），才不會變成兩筆。
    await page.locator(status).getByRole('button', { name: '重試' }).click();
    await expect(page.locator('#booking-result')).toBeVisible();
    expect(sent).toHaveLength(3);
    expect(sent[0]!['idempotencyKey']).toBeTruthy();
    expect(sent[1]).toEqual(sent[0]);
    expect(sent[2]).toEqual(sent[0]);
  });

  for (const [width, height] of PHONES) {
    test(`${width}px 結果不明：「重試」獨立一行、最醒目，「送出預約」收起來`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height });
      await openBooking(page, {
        posts: [{ status: 503, code: 'SERVICE_UNAVAILABLE' }]
      });
      await send(page);
      const retry = page.locator(status).getByRole('button', { name: '重試' });
      await expect(retry).toBeVisible();
      const outer = (await page.locator(status).boundingBox())!;
      const box = (await retry.boundingBox())!;
      expect(box.width).toBeGreaterThan(outer.width * 0.8);
      expect(box.height).toBeGreaterThanOrEqual(56);
      expect(await isPrimary(page, `${status} .inline-retry`)).toBe(true);
      await expect(page.locator('#confirm-patient-booking')).toBeHidden();
    });

    test(`${width}px 請客人來電：打電話是主要按鈕，「送出預約」退成次要`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height });
      await openBooking(page, { posts: [{ status: 409, code: 'CONFLICT' }] });
      await send(page);
      const call = page.locator(`${status} a[href="${PHONE}"]`);
      await expect(call).toHaveCount(1);
      await expect(call).toHaveText('打電話 02-2577-1314');
      expect((await call.boundingBox())!.height).toBeGreaterThanOrEqual(56);
      expect(await isPrimary(page, `${status} a[href="${PHONE}"]`)).toBe(true);
      expect(await isPrimary(page, '#confirm-patient-booking')).toBe(false);
    });
  }

  test('還沒送出時「送出預約」是主要按鈕', async ({ page }) => {
    await openBooking(page);
    await toForm(page);
    expect(await isPrimary(page, '#confirm-patient-booking')).toBe(true);
  });
});

test.describe('主要動作 56px、第一個控制項在首屏', () => {
  for (const [width, height] of PHONES)
    test(`${width}×${height}`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await openBooking(page);
      const tall = async (selector: string) =>
        expect(
          (await page.locator(selector).first().boundingBox())!.height,
          selector
        ).toBeGreaterThanOrEqual(56);
      const first = page.locator('[data-booking-type="initial"]');
      await expect(first).toBeEnabled();
      if (width === 390) await expect(first).toBeInViewport({ ratio: 1 });
      await tall('[data-booking-type="initial"]');
      await tall('#patient-services [data-service]');
      await page.locator('#booking-management-open').click();
      await tall('#booking-lookup-form button[type="submit"]');
      await page.locator('#booking-management-close').click();
      await toSlots(page);
      await expect(page.locator('[data-slot-date]').first()).toBeInViewport({
        ratio: 1
      });
      await tall('[data-slot-date]');
      await tall('[data-patient-slot]');
      await page.locator('[data-patient-slot]').first().click();
      const name = page.locator('#patient-name');
      await expect(name).toBeVisible();
      if (width === 390) await expect(name).toBeInViewport({ ratio: 1 });
      await tall('#confirm-patient-booking');
      await tall('.patient-contact-phone');
    });
});

test('第三步：電話的錯誤不拆開「手機」，國籍的圓圈和字對齊', async ({
  page
}) => {
  await openBooking(page);
  await toForm(page);
  await chooseNationality(page);
  await page.locator('#patient-phone').fill('123');
  await page.locator('#patient-phone').blur();
  const error = page.locator('#patient-phone-error');
  await expect(error).toHaveText('請填 09 開頭的 10 碼手機。');
  for (const width of [320, 360, 375, 390, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    for (const word of ['開頭的', '碼手機'])
      expect(await rowsOf(error, word), `${width} ${word}`).toBe(1);
  }
  const off = await page.locator('.choice-row label').evaluateAll((labels) =>
    labels.map((label) => {
      const range = document.createRange();
      range.selectNodeContents(label.lastChild!);
      const text = range.getBoundingClientRect();
      const dot = label.querySelector('input')!.getBoundingClientRect();
      return Math.abs(text.top + text.height / 2 - (dot.top + dot.height / 2));
    })
  );
  expect(Math.max(...off)).toBeLessThanOrEqual(1.5);
});

test('1280 換到第二步：步驟列完整露出，不被頁首切一半', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1280, height: 800 });
  await openBooking(page);
  await toSlots(page);
  const cut = () =>
    page.evaluate(() => {
      const box = (selector: string) =>
        document.querySelector(selector)!.getBoundingClientRect();
      const header = Math.max(0, box('.patient-header').bottom);
      const stepper = box('.booking-stepper');
      return stepper.top < header && stepper.bottom > header;
    });
  await expect.poll(cut).toBe(false);
  await page.locator('[data-patient-slot]').first().click();
  await expect(page.locator('[data-booking-step="3"]')).toBeVisible();
  await expect.poll(cut).toBe(false);
});

test('第一步：止鼾卡寫「選時段」，回診能做什麼只寫在回診卡上', async ({
  page
}) => {
  await openBooking(page);
  const step = page.locator('[data-booking-step="1"]');
  await expect(
    page.locator('#patient-services [data-service]').first()
  ).toContainText(/止鼾[\s\S]*選時段/);
  await expect(
    page.locator('#patient-services [data-service] .service-go svg')
  ).toHaveCount(1);
  await expect(page.locator('[data-booking-type="follow_up"]')).toContainText(
    '約時間、改期或取消'
  );
  for (const gone of [
    '選擇本次要進行的項目',
    '會自動進到選擇時段',
    '醫師請您回診'
  ])
    await expect(step).not.toContainText(gone);
});

// COMPLETE-PAGE-2026-12-26：約的項目不再寫在完成頁。
test('完成頁只留日期時間，不寫約的是什麼', async ({ page }) => {
  await openBooking(page);
  await send(page);
  const result = page.locator('#booking-result');
  await expect(result).toHaveText(
    /^\d{4}年\d{1,2}月\d{1,2}日 星期.\s*\d{1,2}:\d{2}$/
  );
  await expect(page.locator('[data-booking-result]')).not.toContainText(
    /項目|止鼾|初診/
  );
});

test.describe('第二步的月曆', () => {
  test('跨年的月份寫出年份、每顆一行同寬；日期標題在 390px 是一行', async ({
    page
  }) => {
    await page.setViewportSize({ width: 390, height: 664 });
    await openBooking(page, {
      now: '2026-12-23T10:00:00+08:00',
      slots: openSlots('2026-12-23', 60)
    });
    await toSlots(page);
    await expect(page.locator('#patient-slot-months button')).toHaveText([
      '12 月',
      '2027年1月',
      '2 月'
    ]);
    // 每顆一樣寬、字都在一行，文字不超出按鈕。
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 664 });
      const months = await page
        .locator('#patient-slot-months button')
        .evaluateAll((buttons) =>
          buttons.map((button) => {
            const range = document.createRange();
            range.selectNodeContents(button);
            const text = range.getBoundingClientRect();
            const box = button.getBoundingClientRect();
            return {
              width: Math.round(box.width),
              fits: text.width <= box.width && text.height < 32
            };
          })
        );
      expect(new Set(months.map((month) => month.width)).size).toBe(1);
      expect(months.every((month) => month.fits)).toBe(true);
    }
    const label = page.locator('#active-slot-date-label');
    await expect(label).toHaveText('12月23日 星期三 · 3 個時段');
    expect(
      await label.evaluate((node) => {
        const range = document.createRange();
        range.selectNodeContents(node);
        return new Set(
          [...range.getClientRects()].map((rect) => Math.round(rect.top))
        ).size;
      })
    ).toBe(1);
  });

  test('星期欄固定是有開診的星期幾，不隨月份增減', async ({ page }) => {
    // 2 月的週三全部約滿。
    await openBooking(page, {
      slots: openSlots(
        '2027-01-06',
        60,
        (day) =>
          day.startsWith('2027-02') &&
          new Date(`${day}T00:00:00Z`).getUTCDay() === 3
      )
    });
    await toSlots(page);
    const weekdays = page.locator('#patient-slot-dates > span');
    await expect(weekdays).toHaveText(['週三', '週四', '週五', '週六']);
    await page.locator('[data-slot-month="2027-02"]').click();
    await expect(weekdays).toHaveText(['週三', '週四', '週五', '週六']);
  });
});

test.describe('第三步', () => {
  for (const [width, height] of PHONES)
    test(`${width}px 摘要：時間最大，項目一塊，沒有落單的「・」`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height });
      await openBooking(page);
      await toForm(page);
      const summary = page.locator('#booking-confirmation-summary');
      await expect(summary).toContainText('初診・止鼾');
      const look = await summary.evaluate((box) => {
        const size = (node: Element) =>
          parseFloat(getComputedStyle(node).fontSize);
        const [day, time] = [...box.querySelectorAll('.when')];
        // 逐行收字：每一行的頭尾都不該是「・」或「·」。
        const range = document.createRange();
        const lines = new Map<number, string>();
        const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode())
          for (let at = 0; at < node.textContent!.length; at += 1) {
            range.setStart(node, at);
            range.setEnd(node, at + 1);
            const rect = range.getClientRects()[0];
            if (rect === undefined) continue;
            const row = Math.round(rect.bottom / 8);
            lines.set(row, (lines.get(row) ?? '') + node.textContent![at]);
          }
        return {
          ratio: size(time!.firstElementChild!) / size(day!),
          loose: [...lines.values()].filter((line) =>
            /^\s*[・·]|[・·]\s*$/.test(line)
          )
        };
      });
      expect(look.ratio).toBeGreaterThan(1.4);
      expect(look.loose).toEqual([]);
    });

  test('國籍在聯絡電話前面，按 Tab 的順序也是', async ({ page }) => {
    await openBooking(page);
    await toForm(page);
    await page.locator('#patient-name').focus();
    const seen: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      await page.keyboard.press('Tab');
      seen.push(await page.evaluate(() => document.activeElement!.id));
    }
    expect(seen).toEqual([
      'patient-nationality-domestic',
      'patient-phone',
      'patient-birth-month',
      'patient-birth-day'
    ]);
    // 全空送出：錯誤由上而下，焦點先到姓名；姓名填好就到國籍。
    await page.locator('#synthetic-confirmation').check();
    await page.locator('#patient-name').fill('測試患者甲');
    await page.locator('#confirm-patient-booking').click();
    await expect(page.locator('#patient-nationality-domestic')).toBeFocused();
  });

  test('生日月、日都空白：兩格都標紅；只空一格就標那一格', async ({ page }) => {
    await openBooking(page);
    await toForm(page);
    await page.locator('#confirm-patient-booking').click();
    const month = page.locator('#patient-birth-month');
    const day = page.locator('#patient-birth-day');
    for (const field of [month, day])
      await expect(field).toHaveAttribute('aria-invalid', 'true');
    await month.fill('05');
    await page.locator('#confirm-patient-booking').click();
    await expect(day).toHaveAttribute('aria-invalid', 'true');
    await expect(month).not.toHaveAttribute('aria-invalid', 'true');
  });
});

test.describe('查詢改期視窗', () => {
  test('找不到：紅框裡有整顆的「打電話」按鈕，沒寫是哪一種原因', async ({
    page
  }) => {
    await openBooking(page);
    await page.route('**/v1/return-lookup', (route) =>
      route.fulfill({
        status: 404,
        json: { error: { code: 'NOT_FOUND', message: '查無此人' } }
      })
    );
    await page.locator('#booking-management-open').click();
    await fillLookup(page);
    const status = page.locator('#booking-lookup-status');
    await expect(status).toHaveText(
      '找不到符合的預約。請再確認電話和生日。還是找不到，或約的是初診，請打電話給我們。打電話 02-2577-1314'
    );
    const call = status.locator(`a[href="${PHONE}"]`);
    expect((await call.boundingBox())!.height).toBeGreaterThanOrEqual(56);
  });

  for (const width of [375, 1280])
    test(`${width}px 改期看得到原本是哪一天；按鈕同寬、靠同一邊、56px`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await openBooking(page);
      await lookup(page);
      const card = page.locator('.booking-lookup-card');
      const boxes = () =>
        card
          .locator('.button')
          .evaluateAll((nodes) =>
            nodes.map((node) => node.getBoundingClientRect().toJSON())
          );
      const [move, cancel] = await boxes();
      expect(move.height).toBeGreaterThanOrEqual(56);
      expect(cancel.height).toBeGreaterThanOrEqual(56);
      expect(cancel.x).toBe(move.x);
      expect(cancel.width).toBe(move.width);
      // 「取消這筆預約」和上面那顆至少隔 16px（LAY-T2）。
      expect(cancel.top - move.bottom).toBeGreaterThanOrEqual(16);

      await expandReschedule(page);
      const picker = page.locator('[data-managed-reschedule-slot]');
      await expect(picker).toContainText('原本：1月14日（四） 15:00');
      const day = picker.locator('[data-slot-date="2027-01-14"]');
      await expect(day).toContainText('原本');
      await expect(day).toHaveAccessibleName(/原本約的那天$/);
      await expect(picker.getByText('原本', { exact: true })).toHaveCount(1);
      // 換一天再看，標示還在。
      await picker.locator('[data-slot-date="2027-01-15"]').click();
      await expect(day).toContainText('原本');
    });

  test('查過一次再按「回診」：看得到要填的電話與生日', async ({ page }) => {
    await openBooking(page);
    await lookup(page);
    await page.locator('#booking-management-close').click();
    await page.locator('[data-booking-type="follow_up"]').click();
    await expect(page.locator('#booking-lookup-phone')).toBeVisible();
    // 從「查詢／取消回診」打開時照舊只看卡片。
    await page.locator('#booking-management-close').click();
    await page.locator('#booking-management-open').click();
    await expect(page.locator('#booking-lookup-phone')).toBeHidden();
    await expect(page.locator('.booking-lookup-card')).toBeVisible();
  });

  test('挑時段時背景重讀失敗：按下去照樣問要不要改', async ({ page }) => {
    const { reads } = await openBooking(page);
    await lookup(page);
    await expandReschedule(page);
    reads.fail = true;
    await reread(page);
    await expect(page.locator('#patient-status')).toContainText('讀不到');
    await page.locator('[data-target-slot]').first().click();
    await expect(page.locator('.confirm-dialog-message')).toContainText(
      '改到：'
    );
  });

  test('改期選到一半去查別筆，再查到同一位時從卡片開始', async ({ page }) => {
    await openBooking(page);
    await lookup(page);
    await expandReschedule(page);
    await page.getByRole('button', { name: '查詢其他預約' }).click();
    await expect(page.locator('#booking-lookup-phone')).toBeFocused();
    await fillLookup(page);
    await expect(page.locator('#booking-lookup-form')).toBeHidden();
    await expect(page.locator('[data-managed-reschedule-slot]')).toHaveCount(0);
    await expect(page.locator('[data-managed-cancel]')).toBeVisible();
  });

  test('約好後改期，再改一次：月曆裡沒有打勾的舊時段', async ({ page }) => {
    await openPatientRescheduleControls(page);
    await expandReschedule(page);
    const picker = page.locator('[data-managed-reschedule-slot]');
    // 挑最後一個月：今天那一天過了 10:00 就不能再自己改，下面會沒有「改期」可以按；月底
    // 時這個月也可能只剩一兩天，挑「第三天」會找不到。
    await picker.locator('[data-slot-month]').last().click();
    await picker.locator('[data-slot-date]').first().click();
    await picker.locator('[data-target-slot]').first().click();
    await page.getByRole('button', { name: '確認改期' }).click();
    await expect(page.locator('#booking-lookup-status')).toContainText(
      '預約已改期'
    );
    await expandReschedule(page);
    await expect(picker.locator('[data-target-slot]').first()).toBeVisible();
    await expect(
      picker.locator('[data-target-slot][aria-pressed="true"]')
    ).toHaveCount(0);
  });

  test('卡片晚到：查詢欄收起來時，焦點移到卡片', async ({ page }) => {
    await openBooking(page);
    await page.route('**/patient-managed-actions*.js', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 4000));
      await route.fallback();
    });
    await page.locator('#booking-management-open').click();
    await fillLookup(page);
    await expect(page.locator('.booking-lookup-card')).toBeVisible({
      timeout: 10_000
    });
    await expect(page.locator('.booking-lookup-card')).toBeFocused();
  });

  test('卡片的樣式沒下載到：先畫出卡片，再查一次會重新下載', async ({
    page
  }) => {
    await openBooking(page);
    let broken = true;
    await page.route('**/patient-managed*.css', (route) =>
      broken ? route.abort() : route.fallback()
    );
    await lookup(page);
    const card = page.locator('.booking-lookup-card');
    await expect(card).not.toHaveCSS('display', 'grid');

    broken = false;
    await page.getByRole('button', { name: '查詢其他預約' }).click();
    await fillLookup(page);
    await expect(card).toHaveCSS('display', 'grid');
    // 沒下載到的那個不留在頁面上。
    await expect(
      page.locator('link[href*="patient-managed"][rel="stylesheet"]')
    ).toHaveCount(1);
  });

  for (const [width, height] of PHONES)
    test(`${width}px 查到後收起查詢欄、標題列不捲走，改期用同一套月曆`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height });
      await openBooking(page);
      await lookup(page);
      await expect(page.locator('#booking-lookup-form')).toBeHidden();
      await expandReschedule(page);
      const picker = page.locator('[data-managed-reschedule-slot]');
      await expect(picker.locator('[data-slot-month]').first()).toBeVisible();
      await picker
        .locator('[data-target-slot]')
        .last()
        .scrollIntoViewIfNeeded();
      const close = page.locator('#booking-management-close');
      await expect(close).toBeInViewport({ ratio: 1 });
      expect(
        await close.evaluate((node) => {
          const box = node.getBoundingClientRect();
          return node.contains(
            document.elementFromPoint(
              box.x + box.width / 2,
              box.y + box.height / 2
            )
          );
        })
      ).toBe(true);
      expect(
        (await picker.locator('[data-target-slot]').first().boundingBox())!
          .height
      ).toBeGreaterThanOrEqual(56);

      // 確認框：原時段、新時段各一行，日期不拆行。
      await pickRescheduleSlot(page);
      const message = page.locator('.confirm-dialog-message');
      const rows = await message.evaluate((node) => {
        const range = document.createRange();
        const times = node.querySelectorAll('strong');
        return node.textContent.split('\n').map((line, index) => {
          // 「1月14日（四）」那一段要在同一行。
          const text = times[index]!.firstChild!;
          const date = /\d+月\d+日（.）/.exec(text.textContent!)!;
          range.setStart(text, date.index);
          range.setEnd(text, date.index + date[0].length);
          return {
            line: line.slice(0, 3),
            rows: new Set(
              [...range.getClientRects()].map((rect) => Math.round(rect.top))
            ).size
          };
        });
      });
      expect(rows).toEqual([
        { line: '原本：', rows: 1 },
        { line: '改到：', rows: 1 }
      ]);

      // 要查別筆：查詢欄叫得回來。
      await page.getByRole('button', { name: '不改期' }).click();
      await page.getByRole('button', { name: '查詢其他預約' }).click();
      await expect(page.locator('#booking-lookup-phone')).toBeFocused();
    });
});

// 第四輪（2026-12-25 評分）：預約頁扣分最多的幾件事。
test.describe('第四輪：看得清楚、按得準', () => {
  /** 走到第三步，選第一個時段。 */
  async function toForm(page: Page) {
    await page.locator('#patient-services [data-service]').first().click();
    await page.locator('[data-patient-slot]').first().click();
    await expect(page.locator('#patient-name')).toBeVisible();
  }

  for (const theme of ['light', 'warm', 'dark'] as const)
    test(`${theme} 主題：每一個必填的紅色 * 對比都有 4.5`, async ({ page }) => {
      await page.addInitScript(
        (value) => localStorage.setItem('beauessence_theme', value),
        theme
      );
      await openBooking(page);
      await toForm(page);
      const ratios = await page
        .locator('.required-mark:visible')
        .evaluateAll((marks) => {
          type Colour = [number, number, number, number];
          const parse = (value: string): Colour => {
            const [r = 0, g = 0, b = 0, a = 1] = (
              value.match(/[\d.]+/g) ?? []
            ).map(Number);
            return [r, g, b, a];
          };
          const over = (top: Colour, under: Colour): Colour => [
            top[0] * top[3] + under[0] * (1 - top[3]),
            top[1] * top[3] + under[1] * (1 - top[3]),
            top[2] * top[3] + under[2] * (1 - top[3]),
            1
          ];
          const light = ([r, g, b]: Colour) => {
            const [x, y, z] = [r, g, b].map((raw) => {
              const v = raw / 255;
              return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
            }) as [number, number, number];
            return 0.2126 * x + 0.7152 * y + 0.0722 * z;
          };
          return marks.map((mark) => {
            // 淡化（opacity）和半透明底色都算進去，才是眼睛看到的顏色。
            const layers: Colour[] = [];
            let opacity = 1;
            for (
              let node: Element | null = mark;
              node !== null;
              node = node.parentElement
            ) {
              const style = getComputedStyle(node);
              layers.unshift(parse(style.backgroundColor));
              opacity *= Number(style.opacity);
            }
            const under = layers.reduce((below, layer) => over(layer, below), [
              255, 255, 255, 1
            ] as Colour);
            const ink = parse(getComputedStyle(mark).color);
            const seen = over(
              [ink[0], ink[1], ink[2], ink[3] * opacity],
              under
            );
            const [a, b] = [light(seen), light(under)];
            return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
          });
        });
      expect(ratios.length).toBeGreaterThanOrEqual(5);
      for (const ratio of ratios) expect(ratio).toBeGreaterThanOrEqual(4.5);
    });

  for (const [width, height] of [
    [375, 812],
    [390, 844]
  ] as const)
    test(`${width}px 按「改期」：不用捲就看得到時段，原本的時間只寫一次`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height });
      await openBooking(page);
      await lookup(page);
      const card = page.locator('.booking-lookup-card');
      // 約的時間和第三步、完成頁同一種大字。
      const time = card.locator('.when').last().locator('span').first();
      await expect(time).toHaveText('15:00');
      expect(
        await time.evaluate((node) =>
          parseFloat(getComputedStyle(node).fontSize)
        )
      ).toBeGreaterThanOrEqual(32);

      await card.getByRole('button', { name: '改期' }).click();
      await expect(
        page.getByRole('heading', { name: '改到什麼時候？' })
      ).toBeInViewport();
      await expect(card.locator('[data-target-slot]').first()).toBeInViewport({
        ratio: 1
      });
      expect((await card.innerText()).match(/1月14日/g)).toHaveLength(1);
      await expect(card).toContainText('原本：1月14日（四） 15:00');

      // 收起來就回到原本的卡片。
      await page.getByRole('button', { name: '返回', exact: true }).click();
      await expect(time).toBeVisible();
      await expect(page.locator('#booking-lookup-status')).toBeVisible();
    });

  test('320px 改期換一天：新的時段自己進到畫面裡', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await openBooking(page);
    await lookup(page);
    await expandReschedule(page);
    const picker = page.locator('[data-managed-reschedule-slot]');
    await picker.locator('[data-slot-date]').nth(1).click();
    await expect(picker.locator('[data-target-slot]').first()).toBeInViewport({
      ratio: 1
    });
  });

  test('「查詢其他預約」比「改期」「取消」輕一級', async ({ page }) => {
    await openBooking(page);
    await lookup(page);
    const look = (name: string) =>
      page.getByRole('button', { name, exact: true }).evaluate((node) => {
        const style = getComputedStyle(node);
        return {
          fill: style.backgroundColor,
          height: node.getBoundingClientRect().height,
          weight: Number(style.fontWeight)
        };
      });
    const [other, move] = [await look('查詢其他預約'), await look('改期')];
    expect(other.fill).toBe('rgba(0, 0, 0, 0)');
    expect(other.height).toBeLessThan(move.height);
    expect(other.height).toBeGreaterThanOrEqual(44);
  });

  test('國籍、生日沒有外框，左緣和姓名、電話對齊', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openBooking(page);
    await toForm(page);
    const fields = await page
      .locator('#patient-identity-section .patient-form-section-fields')
      .evaluate((box) =>
        [...box.children]
          .filter((field) => field.getClientRects().length > 0)
          .map((field) => ({
            border: getComputedStyle(field).borderTopWidth,
            left: Math.round(
              field.querySelector('.field-label')!.getBoundingClientRect().left
            ),
            weight: getComputedStyle(field.querySelector('.field-label')!)
              .fontWeight,
            color: getComputedStyle(field.querySelector('.field-label')!).color
          }))
      );
    expect(fields).toHaveLength(4);
    for (const field of fields) expect(field).toEqual(fields[0]);
    expect(fields[0]!.border).toBe('0px');
  });

  test('「選時段」是一顆看得出來的按鈕；還在載入時不是', async ({ page }) => {
    await openBooking(page);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/v1/slots**', async (route) => {
      await held;
      await route.fallback();
    });
    await page.reload();
    const service = page.locator('#patient-services [data-service]').first();
    const go = service.locator('.service-go');
    await expect(service).toContainText('載入中');
    await expect(service).not.toContainText('選時段');
    await expect(go).toHaveCSS('border-top-width', '0px');
    release();
    await expect(go).toHaveText('選時段');
    await expect(go).toHaveCSS('border-top-width', '1px');
    expect((await go.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  });

  test('送出按鈕上方看得到約的日期時間，換了時段跟著換', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openBooking(page);
    await toForm(page);
    const when = page.locator('#booking-summary');
    await expect(when).toContainText('1月6日（三） 15:00');
    const submit = page.locator('#confirm-patient-booking');
    await submit.scrollIntoViewIfNeeded();
    await expect(when).toBeInViewport({ ratio: 1 });
    // 告知要緊貼送出鈕，日期時間就在告知上面，和按鈕同時看得到。
    await expect(submit).toBeInViewport({ ratio: 1 });
    expect((await when.boundingBox())!.y).toBeLessThan(
      (await submit.boundingBox())!.y
    );

    await page.locator('[data-booking-back="2"]').click();
    await page.locator('[data-patient-slot]').last().click();
    await expect(when).toContainText('1月6日（三） 17:00');
  });
});

test('時段按鈕放大只在客人預約頁，員工工作臺不變', async ({ page }) => {
  const height = async (path: string) => {
    await page.goto(path);
    return page.evaluate(() => {
      const box = document.createElement('div');
      box.className = 'sc';
      const chip = document.createElement('button');
      chip.className = 'slot-chip';
      box.append(chip);
      document.body.append(box);
      return getComputedStyle(chip).minHeight;
    });
  };
  expect(await height('/booking')).toBe('56px');
  expect(await height('/staff')).toBe('44px');
});

test.describe('看得出是這間診所：卡片上緣的葉蔭與小樹', () => {
  /** 目前這張卡的樹：沒有放是 'none'，有放就回答有沒有壓到字或按鈕。 */
  const tree = (page: Page) =>
    page
      .locator('.booking-panel:visible')
      .first()
      .evaluate((panel) => {
        const style = getComputedStyle(panel, '::after');
        if (style.display === 'none' || style.backgroundImage === 'none')
          return 'none';
        const box = panel.getBoundingClientRect();
        const right = box.right - parseFloat(style.right);
        const left = right - parseFloat(style.width);
        const top = box.top + parseFloat(style.top);
        const bottom = top + parseFloat(style.height);
        for (const button of panel.querySelectorAll('button')) {
          const at = button.getBoundingClientRect();
          if (
            at.right > left &&
            at.left < right &&
            at.bottom > top &&
            at.top < bottom
          )
            return `壓到按鈕「${button.textContent?.trim()}」`;
        }
        const words = document.createTreeWalker(panel, NodeFilter.SHOW_TEXT);
        const range = document.createRange();
        while (words.nextNode() !== null) {
          range.selectNodeContents(words.currentNode);
          for (const at of range.getClientRects())
            if (
              at.width > 1 &&
              at.right > left &&
              at.left < right &&
              at.bottom > top &&
              at.top < bottom
            )
              return `壓到「${words.currentNode.textContent?.trim()}」`;
        }
        return 'clear';
      });
  const leaves = (page: Page) =>
    page
      .locator('.booking-panel:visible')
      .first()
      .evaluate((panel) => getComputedStyle(panel, '::before').backgroundImage);

  for (const [width, height, form] of [
    [320, 640, 'none'],
    [360, 740, 'clear'],
    [375, 667, 'clear'],
    [390, 844, 'clear'],
    [844, 390, 'clear'],
    [1280, 800, 'clear']
  ] as const)
    test(`${width}×${height}：第二、三步有葉蔭，樹不壓到字`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height });
      await openBooking(page);
      expect(await leaves(page)).toBe('none');
      await page.locator('#patient-services [data-service]').first().click();
      await expect(page.locator('[data-patient-slot]').first()).toBeVisible();
      await expect.poll(() => tree(page)).toBe('clear');
      expect(await leaves(page)).toContain('booking-band');
      await page.locator('[data-patient-slot]').first().click();
      await expect(page.locator('#patient-name')).toBeVisible();
      // 320 寬：第三步上面兩顆按鈕佔滿一列，只留葉蔭。
      await expect.poll(() => tree(page)).toBe(form);
      expect(await leaves(page)).toContain('booking-band');
    });

  test('文字放大 200%：位置不夠，不放樹', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openBooking(page);
    await page.locator('#patient-services [data-service]').first().click();
    await expect.poll(() => tree(page)).toBe('clear');
    await doubleText(page);
    await expect.poll(() => tree(page)).toBe('none');
  });
});

test.describe('第四輪看圖後的修正', () => {
  const status = '#patient-submit-status';
  const submit = '#confirm-patient-booking';
  const unsure = { status: 503, code: 'SERVICE_UNAVAILABLE' };

  // 每一段的時段數不同，按鈕還是一樣寬（曾經上午 90px、晚上 102px）。
  const uneven = openSlots('2027-01-06', 60).flatMap((slot) => {
    const at = (time: string) => ({
      ...slot,
      slotId: `${slot.slotId}_${time.replace(':', '')}`,
      startsAt: slot.startsAt.replace(/T.*/, `T${time}:00.000Z`)
    });
    // 台北時間 10:00、10:30；13:00、15:00、16:00、17:00；18:30（週三、週四）。
    if (!slot.slotId.endsWith('1500')) return [slot];
    return [slot, at('02:00'), at('02:30'), at('05:00'), at('10:30')];
  });
  const widths = (page: Page, scope: string) =>
    page
      .locator(`${scope} .slot-chip`)
      .evaluateAll((chips) => [
        ...new Set(chips.map((chip) => chip.getBoundingClientRect().width))
      ]);
  test('1280：第二步與改期視窗，上午、下午、晚上的時段按鈕同寬', async ({
    page
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await openBooking(page, { slots: uneven });
    await toSlots(page);
    await page.locator('[data-slot-date="2027-01-07"]').click();
    await expect(page.locator('#patient-slots .slot-period')).toHaveCount(3);
    const spread = (all: number[]) => Math.max(...all) - Math.min(...all);
    expect(spread(await widths(page, '#patient-slots'))).toBeLessThan(0.5);
    await lookup(page);
    await expandReschedule(page);
    const dialog = '#booking-management-dialog';
    await page.locator(`${dialog} [data-slot-date="2027-01-08"]`).click();
    await expect(page.locator(`${dialog} .slot-period`)).toHaveCount(3);
    expect(spread(await widths(page, dialog))).toBeLessThan(0.5);
  });

  test('結果不明：只留「重試」，焦點在它上面；改了內容「送出預約」才回來', async ({
    page
  }) => {
    const { sent } = await openBooking(page, { posts: [unsure, unsure] });
    await send(page);
    const retry = page.locator(status).getByRole('button', { name: '重試' });
    await expect(retry).toBeFocused();
    await expect(page.locator(submit)).toBeHidden();
    // 點一下欄位不算改內容。
    await page.locator('#patient-name').click();
    await expect(page.locator(submit)).toBeHidden();
    await page.locator('#patient-name').fill('測試患者乙');
    await expect(page.locator(submit)).toBeVisible();
    await expect(retry).toBeVisible();
    // 改過的內容不會用「重試」送出去。
    await retry.click();
    await expect(page.locator(status)).toContainText('請把內容改回原本的');
    await expect(page.locator(submit)).toBeVisible();
    await expect(page.locator(submit)).toBeFocused();
    expect(sent).toHaveLength(1);
    // 改回原本的再送：同一把鑰匙，不會變成兩筆。
    await page.locator('#patient-name').fill('測試患者甲');
    await page.locator(submit).click();
    await expect(retry).toBeFocused();
    await expect(page.locator(submit)).toBeHidden();
    await page.keyboard.press('Enter');
    await expect(page.locator('#booking-result')).toBeVisible();
    expect(sent).toHaveLength(3);
    expect(sent[1]).toEqual(sent[0]);
    expect(sent[2]).toEqual(sent[0]);
  });

  test('結果不明後改選時段：「送出預約」看得到', async ({ page }) => {
    await openBooking(page, { posts: [unsure] });
    await send(page);
    await expect(page.locator(submit)).toBeHidden();
    await page.locator('[data-booking-back="2"]').click();
    await page.locator('[data-patient-slot]').nth(1).click();
    await expect(page.locator('[data-booking-step="3"]')).toBeVisible();
    await expect(page.locator(submit)).toBeVisible();
  });

  test('確定沒有送出（429）：「送出預約」還在', async ({ page }) => {
    await openBooking(page, { posts: [{ status: 429, code: 'RATE_LIMITED' }] });
    await send(page);
    await expect(page.locator(status)).toContainText('未送出預約');
    await expect(page.locator(submit)).toBeVisible();
    await expect(page.locator(submit)).toBeFocused();
  });

  for (const [width, height] of [
    [320, 568],
    [375, 812],
    [430, 932],
    [1280, 800]
  ] as const)
    test(`${width}px 「選時段」至少 56px 高${width < 500 ? '、撐滿卡片寬' : ''}`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height });
      await openBooking(page);
      const go = page.locator('#patient-services .service-go').first();
      await expect(go).toContainText('選時段');
      const size = await go.evaluate((node) => {
        const card = node.closest('button')!;
        const style = getComputedStyle(card);
        return {
          height: node.getBoundingClientRect().height,
          width: node.getBoundingClientRect().width,
          inside:
            card.clientWidth -
            parseFloat(style.paddingLeft) -
            parseFloat(style.paddingRight)
        };
      });
      expect(size.height).toBeGreaterThanOrEqual(56);
      if (width < 500) expect(size.width).toBeCloseTo(size.inside, 0);
      else expect(size.width).toBeLessThan(200);
    });

  for (const width of [375, 1280])
    test(`${width}px 漏填：國籍兩格紅框，錯誤離欄位一樣遠，第二行對齊文字`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await openBooking(page);
      await toForm(page);
      await page.locator(submit).click();
      const danger = await page
        .locator('#patient-name-error')
        .evaluate((node) => getComputedStyle(node).color);
      for (const label of await page.locator('.choice-row label').all())
        await expect(label).toHaveCSS('border-top-color', danger);
      const seen = await page.evaluate(() => {
        const one = (selector: string) => document.querySelector(selector)!;
        const gap = (above: string, below: string) =>
          one(below).getBoundingClientRect().top -
          one(above).getBoundingClientRect().bottom;
        return {
          gaps: [
            gap('#patient-name', '#patient-name-error'),
            gap('.choice-row', '#patient-nationality-error'),
            gap('#patient-phone', '#patient-phone-error'),
            gap('.date-input', '#patient-birth-error')
          ],
          star: getComputedStyle(
            one('#synthetic-confirmation-text'),
            '::after'
          ).content.includes('*')
        };
      });
      expect(seen.star).toBe(true);
      expect(Math.max(...seen.gaps) - Math.min(...seen.gaps)).toBeLessThan(1);
      // 折成兩行的那一句：每一行的字都從同一條左緣開始。
      const lefts = await page
        .locator('#synthetic-confirmation-error')
        .evaluate((node) => {
          const range = document.createRange();
          range.selectNodeContents(node);
          return [...range.getClientRects()]
            .filter((rect) => rect.width > 1)
            .reduce<Record<number, number>>((rows, rect) => {
              const row = Math.round(rect.top);
              rows[row] = Math.min(rows[row] ?? Infinity, rect.left);
              return rows;
            }, {});
        });
      const starts = Object.values(lefts);
      expect(starts.length).toBeGreaterThan(1);
      expect(Math.max(...starts) - Math.min(...starts)).toBeLessThan(2);
    });

  test('深色主題：第一步也有葉子與樹，沒選的圓圈與方框不是灰底', async ({
    page
  }) => {
    await page.addInitScript(() =>
      localStorage.setItem('beauessence_theme', 'dark')
    );
    for (const width of [375, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await openBooking(page);
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      await expect
        .poll(() =>
          page.evaluate(() =>
            ['::before', '::after'].map((part) =>
              getComputedStyle(
                document.querySelector('.patient-hero')!,
                part
              ).backgroundImage.includes('booking-band')
            )
          )
        )
        .toContain(true);
    }
    await toForm(page);
    for (const id of ['patient-nationality-foreign', 'synthetic-confirmation'])
      expect(
        await page
          .locator(`#${id}`)
          .evaluate((node) => getComputedStyle(node).colorScheme)
      ).toBe('light');
  });

  test('電腦：步驟列還沒到的數字看得到圓圈；字放大時初診、回診對齊', async ({
    page
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await openBooking(page);
    await expect
      .poll(() =>
        page
          .locator('[data-step-indicator="3"] > span')
          .evaluate((node) => getComputedStyle(node).boxShadow)
      )
      .not.toBe('none');
    await doubleText(page);
    const tops = await page
      .locator('[data-booking-type] > strong')
      .evaluateAll((names) =>
        names.map((name) => name.getBoundingClientRect().top)
      );
    expect(Math.abs(tops[0]! - tops[1]!)).toBeLessThan(1);
  });

  // 曾經用螢幕寬的比例定死：客人把字放大，日期反而是整頁最小的字。
  test('375 文字 200%：第三步的日期不比內文小，也不超出卡片', async ({
    page
  }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await openBooking(page);
    await toForm(page);
    await doubleText(page);
    for (const summary of ['#booking-confirmation-summary', '#booking-summary'])
      expect(
        await page
          .locator(`${summary} strong`)
          .first()
          .evaluate((node) => parseFloat(getComputedStyle(node).fontSize)),
        summary
      ).toBeGreaterThanOrEqual(32);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
  });
});

test.describe('最後一批：放大文字、漏填與深色主題', () => {
  const dark = (page: Page) =>
    page.addInitScript(() => localStorage.setItem('beauessence_theme', 'dark'));
  const css = (target: Locator, name: string) =>
    target.evaluate(
      (node, property) => getComputedStyle(node).getPropertyValue(property),
      name
    );
  /** 框的四邊到字最近的距離。 */
  const insets = (target: Locator) =>
    target.evaluate((node) => {
      const words = document.createRange();
      words.selectNodeContents(node);
      const [box, text] = [node, words].map((it) => it.getBoundingClientRect());
      return Math.min(text!.left - box!.left, box!.right - text!.right);
    });

  // 原本左右只留 3px，又是整條膠囊的圓角：折成兩行時第一個字壓到外框。
  for (const width of [320, 375])
    test(`${width} 文字 200%：頁尾電話與隱私權政策離外框夠遠，電話按鈕不斷行`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 812 });
      await openBooking(page);
      await toForm(page);
      await doubleText(page);
      for (const link of await page.locator('.booking-footer__grid a').all()) {
        expect(await insets(link)).toBeGreaterThanOrEqual(16);
        // 圓角最多是一行高的一半：折行時角比膠囊小。
        expect(
          parseFloat(await css(link, 'border-top-left-radius'))
        ).toBeLessThanOrEqual(44);
      }
      const call = page.locator('.patient-contact-phone');
      expect(await rowsOf(call, '02-2577-1314')).toBe(1);
      expect(await insets(call)).toBeGreaterThanOrEqual(8);
      expect(await overflow(page)).toBeLessThanOrEqual(0);
    });

  // 原本送出鈕上方還留著剛才的日期時間，和上面「時段已經不能約了」互相矛盾。
  test('第三步重讀後時段不見了：上下兩處都不再寫那個時間', async ({ page }) => {
    const slots = openSlots('2027-01-06', 60);
    await openBooking(page, { slots });
    await toForm(page);
    const [above, below] = [
      page.locator('#booking-confirmation-summary'),
      page.locator('#booking-summary')
    ];
    await expect(below).toContainText('15:00');
    const { startsAt } = slots.find((slot) => slot.kind === 'initial')!;
    slots.splice(
      0,
      slots.length,
      ...slots.filter((slot) => slot.startsAt !== startsAt)
    );
    await reread(page);
    await expect(above).toBeHidden();
    await expect(below).toHaveText('');
    await expect(below).toBeHidden();
    // 提醒用和其他錯誤同一個粉紅框，不是平常寫日期的那一塊。
    const gone = page.locator('.booking-panel-title [data-state="error"]');
    const words = gone.locator('#booking-slot-gone-text');
    await expect(words).toHaveText('這個時段被約走或過期了，請重選。');
    // 手機上折成兩行：第二行對齊第一行的字，不是對齊驚嘆號。
    await page.setViewportSize({ width: 320, height: 812 });
    const starts = await words.evaluate((node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      // 每一行最左邊的位置；同一行可能分成好幾個框。
      const lines = new Map<number, number>();
      for (const { left, top, width } of range.getClientRects())
        if (width > 0)
          lines.set(top, Math.min(left, lines.get(top) ?? Infinity));
      return [...lines.values()];
    });
    expect(starts).toHaveLength(2);
    expect(Math.abs(starts[0]! - starts[1]!)).toBeLessThanOrEqual(1);
    const look = (target: Locator) =>
      target.evaluate((node) => {
        const { backgroundColor, color } = getComputedStyle(node);
        return { backgroundColor, color };
      });
    expect(await look(gone)).toEqual(
      await page.evaluate(() => {
        const probe = document.createElement('p');
        probe.style.cssText =
          'background: var(--danger-light); color: var(--danger)';
        document.body.append(probe);
        const { backgroundColor, color } = getComputedStyle(probe);
        probe.remove();
        return { backgroundColor, color };
      })
    );
    // 照舊按「上一步」重選；選好了提醒就收掉。
    await page
      .locator('[data-booking-step="3"]')
      .getByRole('button', { name: '上一步' })
      .first()
      .click();
    await page.locator('[data-patient-slot]').first().click();
    await expect(above).toContainText('16:00');
    await expect(gone).toBeHidden();
  });

  test('第一步「選時段」和其他步驟的主要按鈕同一種淡彩', async ({ page }) => {
    await openBooking(page);
    await page.locator('[data-booking-type="initial"]').click();
    const go = page.locator('.service-go').first();
    await expect(go.locator('svg')).toBeVisible();
    const look = (target: Locator) =>
      target.evaluate((node) => {
        const { backgroundImage, borderTopColor, color } =
          getComputedStyle(node);
        return { backgroundImage, borderTopColor, color };
      });
    const first = await look(go);
    // 字也是漸層：要量按鈕自己的底，不然這一條永遠會過。
    expect(await go.evaluate(ownFace)).toContain('gradient');
    await page.locator('#patient-services [data-service]').first().click();
    await page.locator('[data-patient-slot]').first().click();
    expect(first).toEqual(await look(page.locator('#confirm-patient-booking')));
  });

  test('漏填：測試版本那一格也有紅框，錯誤離字的距離和其他欄位一樣', async ({
    page
  }) => {
    await openBooking(page);
    await toForm(page);
    await page.locator('#confirm-patient-booking').click();
    const error = page.locator('#synthetic-confirmation-error');
    await expect(error).toBeVisible();
    const box = page.locator('.consent-preview', { has: error });
    const danger = await css(error, 'color');
    await expect(box).toHaveCSS('border-top-color', danger);
    await expect(box).toHaveCSS('outline-color', danger);
    const gap = (above: string, below: string) =>
      page.evaluate(
        ([upper, lower]) =>
          document.querySelector(lower!)!.getBoundingClientRect().top -
          document.querySelector(upper!)!.getBoundingClientRect().bottom,
        [above, below]
      );
    const usual = await gap('#patient-name', '#patient-name-error');
    const here = await gap(
      '#synthetic-confirmation-text',
      '#synthetic-confirmation-error'
    );
    // 上面是一行字、不是輸入框：字型不同，字的上下空白差 3px 左右。
    expect(Math.abs(here - usual), `${here} ${usual}`).toBeLessThanOrEqual(4);
    // 字放大兩倍時這一格沒有左右內距，紅框也不貼著方框。
    await page.setViewportSize({ width: 375, height: 812 });
    await doubleText(page);
    const [frame, tick] = [
      (await box.boundingBox())!,
      (await page.locator('#synthetic-confirmation').boundingBox())!
    ];
    expect(tick.x - frame.x).toBeGreaterThanOrEqual(6);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
  });

  test('粉紅提示框折行時，每一行都對齊第一行的字', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 812 });
    await openBooking(page);
    await toForm(page);
    await page.locator('#confirm-patient-booking').click();
    const status = page.locator('#patient-submit-status');
    await expect(status).toHaveAttribute('data-state', 'error');
    const lefts = await status.evaluate((node) => {
      const words = document.createRange();
      words.selectNodeContents(node);
      // 同一行可能分成好幾個框，看最左邊的那一個。
      const lines = new Map<number, number>();
      for (const { left, top, width } of words.getClientRects())
        if (width > 0)
          lines.set(top, Math.min(left, lines.get(top) ?? Infinity));
      return [...lines.values()];
    });
    expect(lefts.length).toBeGreaterThan(1);
    expect(Math.max(...lefts) - Math.min(...lefts)).toBeLessThanOrEqual(1);
  });

  test('深色主題：沒選的圓圈是空心，國籍兩格的外框和輸入欄一樣亮', async ({
    page
  }) => {
    await dark(page);
    await openBooking(page);
    await toForm(page);
    const nationality = page.locator('#patient-nationality-foreign');
    await expect(nationality).toHaveCSS('appearance', 'none');
    await expect(nationality).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(nationality).toHaveCSS('border-top-style', 'solid');
    const field = await css(page.locator('#patient-name'), 'border-top-color');
    await expect(
      page.locator('.consent-preview', { has: nationality })
    ).toHaveCSS('border-top-color', field);
    await nationality.check();
    await expect(nationality).not.toHaveCSS('appearance', 'none');
  });

  // 原本漸層的亮度和次要按鈕的底幾乎一樣（1.1 以下），看不出哪一顆是主要的。
  test('深色主題：主要按鈕比次要按鈕亮，字的對比仍在 4.5 以上', async ({
    page
  }) => {
    await dark(page);
    await openBooking(page);
    await toForm(page);
    const send = page.locator('#confirm-patient-booking');
    const face = (await send.evaluate(ownFace)).match(/rgb\([^)]+\)/g)!;
    const plain = await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue('--surface')
    );
    const light = (color: string) => {
      const [r, g, b] = (
        color.trim().startsWith('#')
          ? color
              .trim()
              .slice(1)
              .match(/../g)!
              .map((pair) => parseInt(pair, 16))
          : color.match(/\d+/g)!.map(Number)
      ).map((part) => {
        const c = part / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const ratio = (one: string, other: string) => {
      const [low, high] = [light(one), light(other)].sort((a, b) => a - b);
      return (high! + 0.05) / (low! + 0.05);
    };
    expect(face).toHaveLength(3);
    for (const stop of face)
      expect(ratio(stop, plain), stop).toBeGreaterThanOrEqual(1.7);
    await send.evaluate((node) =>
      node.scrollIntoView({ block: 'center', behavior: 'instant' })
    );
    expect(await paintedContrast(page, send)).toBeGreaterThanOrEqual(4.5);
  });

  test('改期與取消的確認視窗：日期時間加粗，「改到」的時間最大', async ({
    page
  }) => {
    await page.setViewportSize({ width: 320, height: 812 });
    await openBooking(page);
    await lookup(page);
    await page.getByRole('button', { name: '取消這筆預約' }).click();
    const note = page.locator('.confirm-dialog-message');
    await expect(note.locator('strong')).toHaveText(['1月14日（四） 15:00']);
    await page.getByRole('button', { name: '保留預約' }).click();
    await expandReschedule(page);
    await pickRescheduleSlot(page);
    const times = note.locator('strong');
    await expect(times).toHaveCount(2);
    const size = async (index: number) =>
      parseFloat(await css(times.nth(index), 'font-size'));
    expect(await size(1)).toBeGreaterThan(await size(0));
    expect(Number(await css(times.first(), 'font-weight'))).toBeGreaterThan(
      500
    );
    expect(await rowsOf(note, '改到：')).toBe(1);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
  });
});

// 第五輪（2026-12-26 評分）：先是避免按錯或看錯，再來是對齊與一致。
test.describe('第五輪：改期的退路、還差幾項、對齊', () => {
  const dialog = '#booking-management-dialog';
  const leftOf = async (target: Locator) =>
    Math.round((await target.boundingBox())!.x);
  const font = (target: Locator) =>
    target.evaluate((node) => {
      const { fontFamily, fontSize } = getComputedStyle(node);
      return { family: fontFamily, size: parseFloat(fontSize) };
    });
  const left = (page: Page) => page.getByText(/^還差 \d+ 項$/);

  for (const [width, height] of [
    [320, 568],
    [390, 844],
    [1280, 800]
  ] as const)
    test(`${width}px 改期：標題寫「改期」，「返回」一直看得到，按了什麼都沒改`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height });
      await openBooking(page);
      const moves: string[] = [];
      page.on('request', (request) => {
        if (request.url().endsWith('/reschedule')) moves.push(request.url());
      });
      await lookup(page);
      const lookupDialog = page.getByRole('dialog', {
        name: '查詢／取消回診',
        exact: true
      });
      await expect(lookupDialog).toBeVisible();
      await lookupDialog.getByRole('button', { name: '改期' }).click();

      const moving = page.getByRole('dialog', { name: '改期', exact: true });
      await expect(moving).toBeVisible();
      await expect(
        moving.getByRole('button', { name: '關閉改期' })
      ).toBeVisible();
      await expect(
        moving.getByRole('heading', { name: '改到什麼時候？' })
      ).toBeFocused();
      // 只有一顆「返回」，捲到最後一個時段也還在。
      const back = moving.getByRole('button', { name: '返回', exact: true });
      await expect(back).toHaveCount(1);
      await expect(back).toBeInViewport({ ratio: 1 });
      expect((await back.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await moving
        .locator('[data-target-slot]')
        .last()
        .scrollIntoViewIfNeeded();
      await expect(back).toBeInViewport({ ratio: 1 });
      // 標題、返回、關閉同一列。
      const middle = async (target: Locator) => {
        const box = (await target.boundingBox())!;
        return box.y + box.height / 2;
      };
      const title = moving.getByRole('heading', { name: '改期', exact: true });
      const close = page.locator('#booking-management-close');
      expect(
        Math.abs((await middle(title)) - (await middle(back)))
      ).toBeLessThan(4);
      expect(
        Math.abs((await middle(close)) - (await middle(back)))
      ).toBeLessThan(4);

      await back.click();
      await expect(lookupDialog).toBeVisible();
      await expect(back).toHaveCount(0);
      await expect(
        lookupDialog.getByRole('button', { name: '改期', exact: true })
      ).toBeFocused();
      await expect(
        lookupDialog.getByRole('button', { name: '取消這筆預約' })
      ).toBeVisible();
      expect(moves).toEqual([]);
      expect(await overflow(page)).toBeLessThanOrEqual(0);
    });

  test('改期途中關掉、改好了、身分過期：標題都換回來', async ({ page }) => {
    await openBooking(page);
    await lookup(page);
    const title = page.locator('#booking-management-heading');
    // 手機的返回鍵照舊是關掉視窗。
    await expandReschedule(page);
    await expect(title).toHaveText('改期');
    await page.goBack();
    await expect(page.locator(dialog)).toBeHidden();
    await page.locator('#booking-management-open').click();
    await expect(title).toHaveText('查詢／取消回診');

    // 不挑第一天：那是今天，過了 10:00 就不能再自己改。
    await pickRescheduleSlot(page, 'last');
    await page.getByRole('button', { name: '確認改期' }).click();
    await expect(page.locator('#booking-lookup-status')).toContainText(
      '預約已改期'
    );
    await expect(title).toHaveText('查詢／取消回診');

    await page.route('**/reschedule', (route) =>
      route.fulfill({
        status: 401,
        json: { error: { code: 'UNAUTHENTICATED' } }
      })
    );
    await pickRescheduleSlot(page);
    await expect(title).toHaveText('改期');
    await page.getByRole('button', { name: '確認改期' }).click();
    await expect(page.locator('#booking-lookup-status')).toContainText(
      '過太久了，請重新查詢'
    );
    await expect(title).toHaveText('查詢／取消回診');
    await expect(
      page.getByRole('button', { name: '返回', exact: true })
    ).toHaveCount(0);
  });

  for (const [width, height] of [
    [390, 844],
    [1280, 800]
  ] as const)
    test(`${width}px 第三步：「重新開始」離「上一步」「送出預約」都很遠，也比較輕`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height });
      await openBooking(page);
      await toForm(page);
      const box = async (name: string) =>
        (await page.getByRole('button', { name, exact: true }).boundingBox())!;
      const [back, restart, submit] = [
        await box('上一步'),
        await box('重新開始'),
        await box('送出預約')
      ];
      const apart = (one: typeof back, other: typeof back) =>
        Math.max(
          one.x - (other.x + other.width),
          other.x - (one.x + one.width),
          one.y - (other.y + other.height),
          other.y - (one.y + one.height)
        );
      expect(apart(back, restart)).toBeGreaterThanOrEqual(48);
      expect(apart(submit, restart)).toBeGreaterThanOrEqual(48);
      expect(restart.height).toBeGreaterThanOrEqual(44);
      await expect(page.getByRole('button', { name: '重新開始' })).toHaveCSS(
        'border-top-color',
        'rgba(0, 0, 0, 0)'
      );
    });

  for (const [width, height] of [
    [320, 568],
    [390, 664],
    [1280, 800]
  ] as const)
    test(`${width}px 漏填：看得到還差幾項，和紅字一樣多，補一項少一項`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height });
      await openBooking(page);
      await toForm(page);
      await expect(left(page)).toHaveCount(0);
      const submit = page.locator('#confirm-patient-booking');
      const errors = page.locator('#patient-booking-form .field-error:visible');
      await submit.click();
      await expect(page.locator('#patient-name')).toBeFocused();
      await expect(left(page)).toHaveText('還差 5 項');
      await expect(left(page)).toBeInViewport({ ratio: 1 });
      await expect(errors).toHaveCount(5);
      // 送出旁邊那句照舊；這句不另外唸出來。
      await expect(page.locator('#patient-submit-status')).toHaveText(
        '還沒送出：請看欄位下面的提示。'
      );
      expect(
        await left(page).evaluate(
          (node) =>
            node.closest('[aria-live], [role="alert"], [role="status"]') ===
            null
        )
      ).toBe(true);

      await page.locator('#patient-name').fill('測試患者甲');
      await expect(left(page)).toHaveText('還差 4 項');
      await chooseNationality(page);
      // 填錯的也算一項；生日月、日合起來算一項。
      await page.locator('#patient-phone').fill('0912');
      await page.locator('#patient-birth-month').fill('05');
      await expect(left(page)).toHaveText('還差 3 項');
      await expect(errors).toHaveCount(3);
      // 填到下面時還是看得到，不用捲回去。
      await expect(left(page)).toBeInViewport({ ratio: 1 });
      await page.locator('#patient-birth-day').fill('20');
      await page.locator('#patient-phone').fill('0912345678');
      await expect(left(page)).toHaveText('還差 1 項');
      await submit.click();
      await expect(page.locator('#synthetic-confirmation')).toBeFocused();
      await expect(left(page)).toHaveText('還差 1 項');
      await expect(left(page)).toBeInViewport({ ratio: 1 });
      await page.locator('#synthetic-confirmation').check();
      await expect(left(page)).toHaveCount(0);
      expect(await overflow(page)).toBeLessThanOrEqual(0);
    });

  test('還沒按送出，只是離開空的欄位：不寫還差幾項', async ({ page }) => {
    await openBooking(page);
    await toForm(page);
    await page.locator('#patient-name').focus();
    await page.locator('#patient-phone').focus();
    await expect(page.locator('#patient-name-error')).toBeVisible();
    await expect(left(page)).toHaveCount(0);
    // 送出過、重新開始，再走到這一步也不留著。
    await page.locator('#confirm-patient-booking').click();
    await expect(left(page)).toBeVisible();
    await page.getByRole('button', { name: '重新開始' }).click();
    await toForm(page);
    await page.locator('#patient-name').focus();
    await page.locator('#patient-phone').focus();
    await expect(page.locator('#patient-name-error')).toBeVisible();
    await expect(left(page)).toHaveCount(0);
  });

  test('送出前的摘要與改期確認框：時間和第三步同一種大字，「原本」維持小字', async ({
    page
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openBooking(page);
    await lookup(page);
    await expandReschedule(page);
    await page.locator(`${dialog} [data-target-slot]`).last().click();
    const note = page.locator('.confirm-dialog-message');
    await expect(note).toContainText('原本：1月14日（四） 15:00');
    const [before, after] = [
      await font(note.getByText('15:00', { exact: true })),
      await font(note.getByText('17:00', { exact: true }))
    ];
    expect(before.size).toBeLessThan(20);

    // 查到的回診身分會留到下次打開；這裡要從頭約一次。
    await page.evaluate(() => sessionStorage.clear());
    await openBooking(page);
    await toForm(page);
    const [above, below] = [
      await font(
        page.locator('#booking-confirmation-summary').getByText('15:00')
      ),
      await font(page.locator('#booking-summary').getByText('15:00'))
    ];
    expect(above.size).toBeGreaterThanOrEqual(32);
    expect(below).toEqual(above);
    // 確認框裡日期和時間同一種字、同一級，只比原時段大（不再混用大襯線時間）。
    expect(after.family).toBe(before.family);
    expect(after.size).toBeGreaterThan(before.size);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
  });

  for (const [width, height] of [
    [768, 1024],
    [1280, 800]
  ] as const)
    test(`${width}px 第三步：按鈕自己一行，標題、時間、必填說明和表單同一條左緣`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height });
      await openBooking(page);
      await toForm(page);
      const back = page.getByRole('button', { name: '上一步' });
      const title = page.getByRole('heading', { name: '填寫基本資料' });
      const summary = page.locator('#booking-confirmation-summary');
      const edge = await leftOf(page.locator('#patient-identity-section'));
      for (const target of [
        back,
        title,
        summary,
        page.locator('.form-required-note'),
        // 送出鈕上面接的是告知（這種高度的畫面，時間只留上面那一份）。
        page.locator('.privacy-line')
      ])
        expect(await leftOf(target)).toBe(edge);
      const [above, below] = [
        (await back.boundingBox())!,
        (await title.boundingBox())!
      ];
      expect(below.y).toBeGreaterThanOrEqual(above.y + above.height);
      // 右緣也和表單對齊。
      const right = async (target: Locator) => {
        const box = (await target.boundingBox())!;
        return Math.round(box.x + box.width);
      };
      const end = await right(
        page.getByRole('region', { name: '本次門診補充' })
      );
      expect(await right(summary)).toBe(
        width === 768
          ? await right(page.locator('#patient-identity-section'))
          : end
      );
      // 負責人 2026-12-26：「送出預約鍵啊，那些按鍵盡量放到右側，比較方便按」。
      if (width > 768)
        expect(await right(page.locator('#confirm-patient-booking'))).toBe(end);
    });

  for (const width of [390, 768, 1280])
    test(`${width}px 查詢視窗：每一顆按鈕都和上面的欄位、時間同寬`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await openBooking(page);
      const across = async (target: Locator) => {
        const box = (await target.boundingBox())!;
        return [Math.round(box.x), Math.round(box.width)];
      };
      const button = (name: string) =>
        page.locator(dialog).getByRole('button', { name, exact: true });
      await page.locator('#booking-management-open').click();
      expect(await across(button('查詢回診'))).toEqual(
        await across(page.locator('#booking-lookup-phone'))
      );
      await fillLookup(page);
      await expect(page.locator('.booking-lookup-card')).toBeVisible();
      await expect(page.locator('.booking-lookup-card')).toHaveCSS(
        'display',
        'grid'
      );
      const booked = page.locator(`${dialog} .booking-context`);
      for (const name of ['改期', '取消這筆預約', '查詢其他預約'])
        await expect(async () =>
          expect(await across(button(name))).toEqual(await across(booked))
        ).toPass({ timeout: 5000 });
      const column = await across(booked);

      await page.route('**/v1/return-lookup', (route) =>
        route.fulfill({ status: 404, json: { error: { code: 'NOT_FOUND' } } })
      );
      await button('查詢其他預約').click();
      await fillLookup(page);
      // 紅框和欄位同寬；裡面的按鈕撐滿紅框，左右留一樣寬。
      const box = page.locator('#booking-lookup-status');
      const call = box.getByRole('link', { name: /打電話/ });
      await expect(call).toBeVisible();
      await expect.poll(() => across(box)).toEqual(column);
      const uneven = async () => {
        const [outer, inner] = [
          (await box.boundingBox())!,
          (await call.boundingBox())!
        ];
        const before = inner.x - outer.x;
        const after = outer.x + outer.width - inner.x - inner.width;
        return Math.abs(before - after);
      };
      await expect.poll(uneven).toBeLessThanOrEqual(1);
    });

  for (const width of [390, 768, 1280])
    test(`${width}px 讀不到時段：說明卡的字和下面那張卡同一條左緣，按鍵同一條右緣`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await openBooking(page, { failReads: true });
      const card = page.locator('#patient-status');
      await expect(card.getByRole('button', { name: '重試' })).toBeVisible();
      expect(await leftOf(card.locator('strong'))).toBe(
        await leftOf(page.locator('#booking-type-heading'))
      );
      // 大按鍵靠右（負責人 2026-12-26）：和下面最右邊那一格同一條右緣。
      const rightOf = async (target: Locator) => {
        const box = (await target.boundingBox())!;
        return Math.round(box.x + box.width);
      };
      const end = await rightOf(page.locator('[data-booking-type]').last());
      for (const target of [
        card.getByRole('button', { name: '重試' }),
        card.getByRole('link', { name: /打電話/ })
      ])
        expect(await rightOf(target)).toBe(end);
    });

  test('還在載入：初診、回診照原本的深淺，只是不能按；讀不到才變淡', async ({
    page
  }) => {
    const { reads } = await openBooking(page);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/v1/slots**', async (route) => {
      await held;
      await route.fallback();
    });
    reads.fail = true;
    await page.reload();
    const kinds = page.locator('[data-booking-type]');
    await expect(page.locator('#patient-services')).toContainText('載入中');
    for (const kind of await kinds.all()) {
      await expect(kind).toBeDisabled();
      await expect(kind).toHaveCSS('opacity', '1');
    }
    release();
    await expect(page.getByRole('button', { name: '重試' })).toBeVisible();
    for (const kind of await kinds.all()) {
      await expect(kind).toBeDisabled();
      expect(
        await kind.evaluate((node) => Number(getComputedStyle(node).opacity))
      ).toBeLessThan(1);
    }
  });

  for (const theme of ['light', 'warm', 'dark'] as const)
    test(`${theme} 主題：選中的那張卡，圖示的底看得見`, async ({ page }) => {
      await page.addInitScript(
        (value) => localStorage.setItem('beauessence_theme', value),
        theme
      );
      await openBooking(page);
      const chosen = page.locator('[data-booking-type="initial"]');
      await expect(chosen).toHaveAttribute('aria-pressed', 'true');
      const seen = await chosen.evaluate((card) => ({
        card: getComputedStyle(card).backgroundColor,
        icon: getComputedStyle(card.querySelector('.service-icon')!)
          .backgroundColor
      }));
      expect(seen.icon).not.toBe(seen.card);
      expect(seen.icon).not.toBe('rgba(0, 0, 0, 0)');
    });

  test('第二步與改期的月曆：日期格沒有會被裁成方塊的陰影', async ({ page }) => {
    await openBooking(page);
    await toSlots(page);
    const shadows = (scope: string) =>
      page
        .locator(`${scope} [data-slot-date]`)
        .evaluateAll((days) => [
          ...new Set(days.map((day) => getComputedStyle(day).boxShadow))
        ]);
    await expect.poll(() => shadows('#patient-slot-dates')).toEqual(['none']);
    await lookup(page);
    await expandReschedule(page);
    expect(await shadows(dialog)).toEqual(['none']);
  });
});

// PATIENT-COPY-2026-12-26：說明文字改短；拿掉的字，畫面和報讀軟體都不能再有。
test.describe('說明文字改短', () => {
  const REMOVED =
    /台北時間|全額自費|實際時間到診後確認|依健保規定辦理|返回類型與項目|只需要月與日|例如 0912345678|病情細節|欄位為必填|有欄位需要修正|社群訊息|末碼|開放給其他人約/;
  /** 整頁的字，連看不到但報讀軟體會唸的和按鈕名稱都算。 */
  const everyWord = (page: Page) =>
    page.evaluate(() =>
      [
        document.body.textContent,
        ...[...document.querySelectorAll('[aria-label]')].map((node) =>
          node.getAttribute('aria-label')
        )
      ].join('\n')
    );

  test('從第一步到完成頁都是新的字', async ({ page }) => {
    await openBooking(page);
    await expect(page.locator('.booking-service-hint')).toHaveText(
      '健保門診。自費項目由醫師說明。'
    );
    await expect(page.locator('#patient-services .service-text')).toHaveText(
      '止鼾'
    );
    expect(await everyWord(page)).not.toMatch(REMOVED);
    await toForm(page);
    const form = page.locator('#patient-booking-form');
    await expect(form).toContainText('請帶健保卡。沒帶先付費，補卡再退。');
    await expect(form.locator('.form-required-note')).toHaveText('* 必填');
    await expect(page.locator('#patient-birth-hint')).toHaveText('不用填年份');
    await expect(page.locator('#patient-note-hint')).toHaveText(
      '最多 120 字。不要寫病情或健康資料，看診時再說。'
    );
    await expect(page.locator('.patient-contact-options')).toContainText(
      '急事請來電，傳訊息不會更改預約。'
    );
    await page.locator('#confirm-patient-booking').click();
    await expect(page.locator('#patient-name-error')).toBeVisible();
    expect(await everyWord(page)).not.toMatch(REMOVED);
    await page.reload();
    await expect(page.locator('#patient-status')).toHaveText(
      '已帶回剛才選的時段。'
    );
    await page.locator('#patient-name').fill('測試患者甲');
    await chooseNationality(page);
    await page.locator('#patient-phone').fill('0912345678');
    await fillBirthDate(page, { month: '05', day: '20' });
    await page.locator('#synthetic-confirmation').check();
    await page.locator('#confirm-patient-booking').click();
    await expect(page.locator('#booking-result')).toBeVisible();
    expect(await everyWord(page)).not.toMatch(REMOVED);
  });

  test('兩個小標和「找到 1 筆預約」：畫面不佔位置，報讀軟體還讀得到', async ({
    page
  }) => {
    await openBooking(page);
    await toForm(page);
    const small = async (target: Locator) => {
      const box = (await target.boundingBox())!;
      return box.width <= 1 && box.height <= 1;
    };
    for (const name of ['本人基本資料', '本次門診補充']) {
      const heading = page.getByRole('heading', { name });
      await expect(heading).toHaveCount(1);
      expect(await small(heading), name).toBe(true);
      await expect(page.getByRole('region', { name })).toHaveCount(1);
    }
    await lookup(page);
    const found = page.locator('#booking-lookup-status');
    await expect(found).toHaveText('找到 1 筆預約。');
    // 字剛寫上去的那一格，縮成一點的樣式還沒生效（減少動態時過渡是 0.01ms）。
    await expect.poll(() => small(found)).toBe(true);
    await expect(page.locator('#booking-lookup-guidance')).toHaveText(
      '這裡只查得到回診；初診請來電 02-2577-1314。'
    );
    expect(await everyWord(page)).not.toMatch(REMOVED);
  });

  test('電腦第二步：「上一步」和標題在同一條水平線', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await openBooking(page);
    await toSlots(page);
    // 兩個框在同一個畫格量：分兩次量，中間整塊挪一下就會量出差距。
    const apart = await page.evaluate(() => {
      const middle = (selector: string) => {
        const box = document.querySelector(selector)!.getBoundingClientRect();
        return box.y + box.height / 2;
      };
      return Math.abs(
        middle('[data-booking-back="1"]') - middle('#slot-choice-heading')
      );
    });
    expect(apart).toBeLessThanOrEqual(1.5);
  });

  test('手機：健保卡那句只在標點後面換行', async ({ page }) => {
    await openBooking(page);
    await toForm(page);
    for (const width of [320, 375, 390]) {
      await page.setViewportSize({ width, height: 800 });
      expect(
        await linesOf(page, '#patient-booking-form', '補卡再退。'),
        String(width)
      ).toBe(1);
    }
  });
});

// 負責人 2026-12-26 看電腦版第三步：聯絡卡移到右上的空位。手機一欄，照舊在送出鈕下面。
test.describe('第三步：「需要其他協助？」放在右欄的空位', () => {
  const spots = async (page: Page) => {
    const contact = page.locator('#patient-contact-options');
    await expect(contact.getByRole('link', { name: 'LINE' })).toBeVisible();
    const box = async (target: Locator) => (await target.boundingBox())!;
    return {
      person: await box(page.locator('#patient-identity-section')),
      extra: await box(page.getByRole('region', { name: '本次門診補充' })),
      contact: await box(contact),
      privacy: await box(page.locator('.privacy-line')),
      submit: await box(page.locator('#confirm-patient-booking'))
    };
  };

  for (const [width, scale] of [
    [1280, 1],
    [900, 1],
    [1280, 2]
  ] as const)
    test(`${width}px、文字 ${scale} 倍：在右欄補充欄位的正下方，不佔送出鈕下面`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await openBooking(page);
      await toForm(page);
      if (scale === 2) await doubleText(page);
      const { person, extra, contact, privacy } = await spots(page);
      expect(Math.abs(contact.x - extra.x)).toBeLessThanOrEqual(1);
      expect(Math.abs(contact.width - extra.width)).toBeLessThanOrEqual(1);
      expect(Math.abs(person.y - extra.y)).toBeLessThanOrEqual(1);
      const gap = contact.y - extra.y - extra.height;
      expect(gap).toBeGreaterThan(0);
      expect(gap).toBeLessThanOrEqual(32);
      // 兩欄都排完才輪到送出前的告知，誰也不壓到誰。
      for (const side of [person, contact])
        expect(side.y + side.height).toBeLessThanOrEqual(privacy.y);
      expect(await overflow(page)).toBeLessThanOrEqual(0);
    });

  for (const [width, height] of PHONES)
    test(`${width}px 手機：照舊在送出鈕下面`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await openBooking(page);
      await toForm(page);
      const { contact, submit } = await spots(page);
      expect(contact.y).toBeGreaterThan(submit.y + submit.height);
    });

  test('按 Tab 的順序不變：送出鈕之後才是聯絡方式', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await openBooking(page);
    await toForm(page);
    await spots(page);
    await page.locator('#confirm-patient-booking').focus();
    await page.keyboard.press('Tab');
    await expect(page.locator('.patient-contact-phone')).toBeFocused();
  });

  test('回診不用填個人資料：補充在左、聯絡在右，同一排', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await openBooking(page);
    await page.route('**/v1/return-lookup', (route) =>
      route.fulfill({
        json: { outcome: 'schedule', sessionId: 'return_session_synthetic' }
      })
    );
    await page.locator('#booking-management-open').click();
    await fillLookup(page);
    await page.locator('[data-return-book]').click();
    await expect(page.locator('[data-booking-step="2"]')).toBeVisible();
    await page.locator('[data-patient-slot]').first().click();
    await expect(page.locator('#patient-identity-section')).toBeHidden();
    const extra = (await page
      .getByRole('region', { name: '本次門診補充' })
      .boundingBox())!;
    const contact = page.locator('#patient-contact-options');
    await expect(contact.getByRole('link', { name: 'LINE' })).toBeVisible();
    const beside = (await contact.boundingBox())!;
    expect(beside.x).toBeGreaterThan(extra.x + extra.width);
    expect(Math.abs(beside.y - extra.y)).toBeLessThanOrEqual(1);
    expect(beside.y + beside.height).toBeLessThanOrEqual(
      (await page.locator('.privacy-line').boundingBox())!.y
    );
  });
});

// 負責人 2026-12-26：「送出預約鍵啊，那些按鍵盡量放到右側，比較方便按」。
test.describe('大按鍵：電腦靠右，手機撐滿', () => {
  /** 按鍵到所在卡片內容左右兩邊的距離。 */
  const sides = async (button: Locator, card: Locator) =>
    card.evaluate(
      (node, target) => {
        const style = getComputedStyle(node);
        const box = node.getBoundingClientRect();
        const { left, right } = target.getBoundingClientRect();
        return {
          before: Math.round(left - box.left - parseFloat(style.paddingLeft)),
          after: Math.round(box.right - parseFloat(style.paddingRight) - right)
        };
      },
      (await button.elementHandle())!
    );

  for (const [width, height] of [...PHONES, [1280, 800]] as const) {
    const expected = (spot: { before: number; after: number }) => {
      expect(Math.abs(spot.after)).toBeLessThanOrEqual(1);
      if (width === 1280) expect(spot.before).toBeGreaterThan(200);
      else expect(Math.abs(spot.before)).toBeLessThanOrEqual(1);
    };
    test(`${width}px「送出預約」`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await openBooking(page);
      await toForm(page);
      expected(
        await sides(
          page.getByRole('button', { name: '送出預約' }),
          page.locator('[data-booking-step="3"]')
        )
      );
    });
    test(`${width}px 送出結果不確定：「重新開始」不貼著上面那行字`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height });
      await openBooking(page, {
        posts: [{ status: 503, code: 'SERVICE_UNAVAILABLE' }]
      });
      await send(page);
      await expect(page.locator('#patient-submit-status')).toContainText(
        '還不確定有沒有約成'
      );
      await expect(page.getByRole('button', { name: '送出預約' })).toBeHidden();
      const notice = (await page.locator('.privacy-line').boundingBox())!;
      const restart = (await page
        .getByRole('button', { name: '重新開始', exact: true })
        .boundingBox())!;
      expect(restart.y - notice.y - notice.height).toBeGreaterThanOrEqual(8);
    });
    test(`${width}px 讀不到時段的「重試」和「打電話」`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await openBooking(page, { failReads: true });
      const status = page.locator('#patient-status');
      for (const button of [
        status.getByRole('button', { name: '重試' }),
        status.getByRole('link', { name: /打電話/ })
      ]) {
        await expect(button).toBeVisible();
        expected(await sides(button, status));
      }
    });
  }
});

// 第六輪（2026-12-26 評分）。
test.describe('第六輪：完成頁最後一顆按鈕', () => {
  test('改期完成寫「再約一筆」，取消完成照舊是「重新預約」', async ({
    page
  }) => {
    await openPatientRescheduleControls(page);
    await pickRescheduleSlot(page, 'last');
    await page.getByRole('button', { name: '確認改期' }).click();
    const heading = page.locator('#booking-complete-heading');
    const again = page.locator('#book-another');
    await expect(heading).toHaveText('預約已改期');
    await expect(again).toHaveText('再約一筆');
    await page.locator('[data-managed-cancel]').click();
    await page.getByRole('button', { name: '確認取消' }).click();
    await expect(heading).toHaveText('預約已取消');
    await expect(again).toHaveText('重新預約');
    await page.keyboard.press('Escape');
    await again.click();
    await expect(page.locator('[data-booking-step="1"]')).toBeVisible();
  });
});

test.describe('第六輪：頁尾和主卡片同一條左右緣', () => {
  const edges = async (target: Locator) => {
    const box = (await target.boundingBox())!;
    return [box.x, box.x + box.width] as const;
  };
  for (const width of [1280, 1100, 800])
    test(`${width}px：每一步和完成頁都對齊`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await openBooking(page);
      await expect(page.locator('#patient-status')).toContainText('已載入');
      const aligned = async (step: string) => {
        const [left, right] = await edges(
          page.locator('.booking-panel:visible')
        );
        const footer = await edges(page.locator('.booking-footer__legal'));
        expect(Math.abs(footer[0] - left), step).toBeLessThanOrEqual(1);
        expect(Math.abs(footer[1] - right), step).toBeLessThanOrEqual(1);
        const [logo] = await edges(
          page.locator('.booking-footer__brand > img')
        );
        expect(Math.abs(logo - left), step).toBeLessThanOrEqual(1);
        // 四欄排成一列時，最右邊那一格的內容也貼齊卡片右緣。
        if (width > 1024) {
          const [, theme] = await edges(page.locator('#theme-picker'));
          expect(Math.abs(theme - right), step).toBeLessThanOrEqual(1);
        }
      };
      await aligned('第一步');
      await toSlots(page);
      await aligned('第二步');
      await page.locator('[data-booking-back="1"]').click();
      await send(page);
      await expect(page.locator('#booking-result')).toBeVisible();
      await aligned('完成頁');
      await page.getByRole('button', { name: '幫其他人預約' }).click();
      await toForm(page);
      await aligned('第三步');
      expect(await overflow(page)).toBeLessThanOrEqual(0);
    });
});

test.describe('第六輪：第二步的說明不蓋到右上角的樹', () => {
  /** 有底色或外框、又碰到樹的東西；樹是卡片的 ::after。 */
  const onTree = (page: Page) =>
    page.locator('[data-booking-step="2"]').evaluate((panel) => {
      const tree = getComputedStyle(panel, '::after');
      const card = panel.getBoundingClientRect();
      const edge = parseFloat(getComputedStyle(panel).borderTopWidth);
      const right = card.right - edge - parseFloat(tree.right);
      const bottom =
        card.top + edge + parseFloat(tree.top) + parseFloat(tree.height);
      const left = right - parseFloat(tree.width);
      return [...panel.querySelectorAll('*')]
        .filter((node) => {
          const { backgroundColor, borderTopWidth } = getComputedStyle(node);
          const box = node.getBoundingClientRect();
          return (
            box.width > 0 &&
            (backgroundColor !== 'rgba(0, 0, 0, 0)' ||
              borderTopWidth !== '0px') &&
            box.right > left &&
            box.left < right &&
            box.top < bottom
          );
        })
        .map((node) => node.id || node.className);
    });
  for (const [width, scale] of [
    [1280, 1],
    [800, 1],
    [1280, 2],
    [375, 1]
  ] as const)
    test(`${width}px、文字 ${scale} 倍：讀不到、載入中、沒有時段、剛被約走`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 800 });
      const { reads } = await openBooking(page);
      await toSlots(page);
      const card = page.locator('[data-booking-step="2"]');
      // 樹跟著 patient-brand.css 晚一點到。
      await expect
        .poll(() =>
          card.evaluate((node) => getComputedStyle(node, '::after').position)
        )
        .toBe('absolute');
      if (scale === 2) await doubleText(page);
      reads.fail = true;
      await reread(page);
      const status = page.locator('#patient-read-status');
      await expect(status).toContainText('讀不到');
      expect(await onTree(page)).toEqual([]);

      reads.fail = false;
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      await page.route('**/v1/slots**', async (route) => {
        await held;
        await route.fulfill({ json: { slots: [] } });
      });
      await status.getByRole('button', { name: '重試' }).click();
      await expect(card).toContainText('正在載入');
      expect(await onTree(page)).toEqual([]);
      release();
      await expect(card).toContainText('目前沒有可以約的時間');
      expect(await onTree(page)).toEqual([]);
    });

  test('最後一個時段剛被約走：紅框也不蓋到', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await openBooking(page);
    await page.route('**/v1/bookings', (route) =>
      route.fulfill({
        status: 409,
        json: { error: { code: 'CONFLICT', reason: 'SLOT_TAKEN' } }
      })
    );
    await toForm(page);
    await page.route('**/v1/slots**', (route) =>
      route.fulfill({ json: { slots: [] } })
    );
    await page.locator('#patient-name').fill('測試患者甲');
    await chooseNationality(page);
    await page.locator('#patient-phone').fill('0912345678');
    await fillBirthDate(page, { month: '05', day: '20' });
    await page.locator('#synthetic-confirmation').check();
    await page.locator('#confirm-patient-booking').click();
    await expect(page.locator('#patient-read-status')).toContainText('沒約到');
    await expect(page.locator('[data-booking-step="2"]')).toContainText(
      '目前沒有可以約的時間'
    );
    expect(await onTree(page)).toEqual([]);
  });
});

test.describe('第六輪：「必填」和「還差幾項」同一行', () => {
  for (const [width, height, scale] of [
    [320, 568, 1],
    [375, 812, 1],
    [1280, 800, 1],
    [320, 568, 2],
    [375, 812, 2]
  ] as const)
    test(`${width}px、文字 ${scale} 倍：左邊必填、右邊還差，誰也不壓到誰`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height });
      await openBooking(page);
      await toForm(page);
      if (scale === 2) await doubleText(page);
      const note = page.locator('.form-required-note');
      const box = async (target: Locator) => (await target.boundingBox())!;
      const fields = page.locator('#patient-identity-section');
      const top = async () =>
        (await box(fields)).y + (await page.evaluate(() => scrollY));
      const before = await top();
      await page.locator('#confirm-patient-booking').click();
      const left = page.getByText(/^還差 \d+ 項$/);
      await expect(left).toBeVisible();
      await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
      // 多出「還差」不把欄位往下推。
      expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(1);
      const [required, pill, form] = [
        await box(note),
        await box(left),
        await box(page.locator('#patient-booking-form'))
      ];
      const middle = (it: typeof pill) => it.y + it.height / 2;
      expect(Math.abs(middle(required) - middle(pill))).toBeLessThanOrEqual(2);
      expect(Math.abs(required.x - form.x)).toBeLessThanOrEqual(1);
      expect(
        Math.abs(pill.x + pill.width - form.x - form.width)
      ).toBeLessThanOrEqual(1);
      const words = await note.evaluate((node) => {
        const range = document.createRange();
        range.selectNodeContents(node);
        return range.getBoundingClientRect().right;
      });
      expect(words).toBeLessThan(pill.x);
      // 上面離說明、下面離欄位都不留一大塊。
      const hint = await box(page.locator('#patient-test-note'));
      const rem = 16 * scale;
      expect(pill.y - hint.y - hint.height).toBeLessThanOrEqual(1.25 * rem);
      expect((await box(fields)).y - pill.y - pill.height).toBeLessThanOrEqual(
        0.75 * rem
      );
      expect(await overflow(page)).toBeLessThanOrEqual(0);
    });
});

test.describe('第六輪：文字放大兩倍時的換行', () => {
  /** 畫面上以句號、逗號這類標點開頭的那幾行。 */
  const strays = (page: Page) =>
    page.evaluate(() => {
      const found: string[] = [];
      const blocks = new Map<Element, { text: string; middle: number }[]>();
      const walk = document.createTreeWalker(
        document.body,
        NodeFilter.SHOW_TEXT
      );
      const range = document.createRange();
      while (walk.nextNode()) {
        const node = walk.currentNode as Text;
        let block = node.parentElement!;
        // 只給報讀軟體的、選單裡的不算。
        if (block.closest('option, .visually-hidden, [data-state="found"]'))
          continue;
        while (getComputedStyle(block).display.startsWith('inline'))
          block = block.parentElement!;
        const lines = blocks.get(block) ?? [];
        blocks.set(block, lines);
        for (let index = 0; index < node.data.length; index += 1) {
          range.setStart(node, index);
          range.setEnd(node, index + 1);
          const box = [...range.getClientRects()].find((it) => it.width > 0);
          const letter = node.data[index]!;
          if (box === undefined || letter.trim() === '') continue;
          const middle = box.top + box.height / 2;
          const last = lines.at(-1);
          if (last !== undefined && Math.abs(last.middle - middle) < 12)
            last.text += letter;
          else lines.push({ text: letter, middle });
        }
      }
      for (const lines of blocks.values())
        if (
          lines.slice(1).some(({ text }) => /^[。，、；：？！）」]/.test(text))
        )
          found.push(lines.map(({ text }) => text).join('／'));
      return found;
    });

  for (const [width, height] of [
    [320, 568],
    [375, 812],
    [1024, 768],
    [1280, 800]
  ] as const)
    test(`${width}px：句號、逗號不會自己掉到下一行`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      const check = async (state: string) =>
        expect(await strays(page), state).toEqual([]);
      const open = async (options: Parameters<typeof openBooking>[1] = {}) => {
        await page.evaluate(() => {
          if (location.protocol !== 'about:') sessionStorage.clear();
        });
        await openBooking(page, options);
        await expect(page.locator('#booking-management-open')).toBeEnabled();
        await doubleText(page);
      };
      await open();
      await check('第一步');
      await toForm(page);
      await check('第三步');
      await page.locator('#confirm-patient-booking').click();
      await expect(page.locator('#patient-name-error')).toBeVisible();
      await check('漏填');
      await page.locator('#patient-nationality-foreign').check();
      await page.locator('#patient-birth-month').fill('13');
      await page.locator('#patient-birth-day').fill('40');
      await page.locator('#patient-phone').fill('');
      await check('填錯');
      await page.locator('#open-privacy-policy').click();
      await expect(page.locator('.policy-dialog-body')).toContainText('蒐集');
      await check('告知');
      await page.keyboard.press('Escape');
      await reread(page);
      await expect(page.locator('#booking-slot-gone')).toBeVisible();
      await check('時段不見了');

      await open({ slots: [] });
      await toSlots(page);
      await check('沒有時段');
      await open({ failReads: true });
      await check('讀不到時段');
      for (const [status, code] of [
        [503, 'SERVICE_UNAVAILABLE'],
        [409, 'CONFLICT'],
        [429, 'RATE_LIMITED']
      ] as const) {
        await open({ posts: [{ status, code }] });
        await send(page);
        await expect(page.locator('#patient-submit-status')).toHaveAttribute(
          'data-state',
          'error'
        );
        await check(code);
      }
      await open();
      await page.locator('#booking-management-open').click();
      await check('查詢');
      await fillLookup(page);
      await pickRescheduleSlot(page, 'last');
      await page.getByRole('button', { name: '確認改期' }).click();
      await expect(page.locator('#booking-lookup-status')).toContainText(
        '預約已改期'
      );
      await check('改期完成');
      expect(await overflow(page)).toBeLessThanOrEqual(0);
    });

  for (const width of [320, 375, 390, 700, 800, 1280])
    test(`${width}px 步驟列：圓圈同一條水平線，名稱最多兩行，「項目」不拆開`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 812 });
      await openBooking(page);
      await doubleText(page);
      const steps = page.locator('.booking-stepper li');
      const tops = await steps
        .locator('span')
        .evaluateAll((circles) =>
          circles.map((circle) => circle.getBoundingClientRect().top)
        );
      expect(Math.max(...tops) - Math.min(...tops)).toBeLessThanOrEqual(1);
      for (const name of ['類型與項目', '日期時段', '基本資料'])
        expect(
          await rowsOf(steps.getByText(name), name),
          name
        ).toBeLessThanOrEqual(2);
      const first = steps.getByText('類型與項目');
      expect(await rowsOf(first, '類型')).toBe(1);
      expect(await rowsOf(first, '項目')).toBe(1);
      expect(await overflow(page)).toBeLessThanOrEqual(0);
    });
});

test.describe('第六輪：第三步的時段不見了，就地帶回去重選', () => {
  const gone = (page: Page) => page.locator('#booking-slot-gone');
  const submit = (page: Page) => page.locator('#confirm-patient-booking');
  const again = (page: Page) =>
    gone(page).getByRole('button', { name: '重選時段' });
  const faded = async (page: Page) =>
    Number(
      await submit(page).evaluate((node) => getComputedStyle(node).opacity)
    );

  for (const [width, height] of [
    [320, 568],
    [375, 812],
    [1280, 800]
  ] as const)
    test(`${width}px 時段被約走：說約不到了，「重選時段」回第二步，填好的都還在`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height });
      const slots = openSlots('2027-01-06', 60);
      const { sent } = await openBooking(page, { slots });
      await toForm(page);
      await expect(submit(page)).toHaveAttribute('aria-disabled', 'false');
      await page.locator('#patient-name').fill('測試患者甲');
      await chooseNationality(page);
      await page.locator('#patient-phone').fill('0912345678');
      await fillBirthDate(page, { month: '05', day: '20' });
      await page.locator('#synthetic-confirmation').check();
      slots.find((slot) => slot.kind === 'initial')!.available = false;
      await reread(page);
      await expect(gone(page).locator('#booking-slot-gone-text')).toHaveText(
        '這個時段被約走或過期了，請重選。'
      );
      await expect(again(page)).toHaveAccessibleDescription(
        '這個時段被約走或過期了，請重選。'
      );
      // 大按鍵 56px；電腦靠右、和文字同一排，手機撐滿。
      const [box, button, words] = [
        (await gone(page).boundingBox())!,
        (await again(page).boundingBox())!,
        (await gone(page).locator('#booking-slot-gone-text').boundingBox())!
      ];
      expect(button.height).toBeGreaterThanOrEqual(56);
      expect(box.x + box.width - button.x - button.width).toBeLessThanOrEqual(
        16
      );
      if (width === 1280) {
        expect(button.x).toBeGreaterThan(words.x + words.width);
        expect(box.height).toBeLessThan(96);
      } else expect(button.y).toBeGreaterThanOrEqual(words.y + words.height);

      // 「送出預約」變淡；真的按了（或在欄位按 Enter）就帶到「重選時段」。
      await expect(submit(page)).toHaveAttribute('aria-disabled', 'true');
      expect(await faded(page)).toBeLessThan(0.7);
      await submit(page).click({ force: true });
      await expect(again(page)).toBeFocused();
      await expect(again(page)).toBeInViewport({ ratio: 1 });
      await page.locator('#patient-name').press('Enter');
      await expect(again(page)).toBeFocused();
      expect(sent).toEqual([]);
      expect(await overflow(page)).toBeLessThanOrEqual(0);

      await again(page).click();
      await expect(page.locator('#slot-choice-heading')).toBeFocused();
      await page.locator('[data-patient-slot]').first().click();
      await expect(gone(page)).toBeHidden();
      await expect(page.locator('#patient-name')).toHaveValue('測試患者甲');
      await expect(page.locator('#synthetic-confirmation')).toBeChecked();
      await expect(submit(page)).toHaveAttribute('aria-disabled', 'false');
      expect(await faded(page)).toBe(1);
      await submit(page).click();
      await expect(page.locator('#booking-result')).toContainText('16:00');
      expect(sent).toHaveLength(1);
    });

  test('分不出是不是被約走（沒讀到、時段其實還在）：只請客人再選，不說死', async ({
    page
  }) => {
    const { reads } = await openBooking(page);
    await toForm(page);
    reads.fail = true;
    await reread(page);
    const words = gone(page).locator('#booking-slot-gone-text');
    await expect(page.locator('#patient-submit-status')).toContainText(
      '讀不到'
    );
    await expect(words).toHaveText('請再選一次時段。');
    // 第二步接著說為什麼選不了，也有「重試」。
    await again(page).click();
    await expect(
      page.locator('#patient-read-status').getByRole('button', { name: '重試' })
    ).toBeVisible();
    reads.fail = false;
    await page.locator('#patient-read-status button').click();
    await page.locator('[data-patient-slot]').first().click();
    await reread(page);
    await expect(words).toHaveText('請再選一次時段。');
  });
});

test.describe('電腦第三步、載入中與放大文字', () => {
  // 上面和送出鈕前各一份時間，電腦的畫面夠高，會同時看到兩次。
  for (const [width, height, kind] of [
    [1280, 800, 'initial'],
    [1280, 1080, 'initial'],
    [768, 1024, 'initial'],
    [1280, 640, 'initial'],
    [1280, 800, 'follow_up'],
    [1280, 640, 'follow_up']
  ] as const)
    test(`${width}×${height} ${kind === 'initial' ? '初診' : '回診'}第三步：捲到哪裡，選好的時間都只看到一次`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height });
      await openBooking(page);
      if (kind === 'initial') await toForm(page);
      else {
        await page.route('**/v1/return-lookup', (route) =>
          route.fulfill({
            json: { outcome: 'schedule', sessionId: 'return_session_synthetic' }
          })
        );
        await page.locator('#booking-management-open').click();
        await fillLookup(page);
        await page.locator('[data-return-book]').click();
        await page.locator('[data-patient-slot]').first().click();
        await expect(page.locator('#patient-identity-section')).toBeHidden();
      }
      await expect(page.getByRole('link', { name: 'LINE' })).toBeVisible();
      const summary = page.locator('#booking-confirmation-summary');
      await expect(summary).toBeVisible();
      await expect(summary).toContainText('15:00');
      const seen = await page.evaluate(() => {
        const most = { times: 0, first: 0 };
        const spots = ['#booking-confirmation-summary', '#booking-summary'];
        for (let top = 0; top <= document.body.scrollHeight; top += 40) {
          scrollTo({ top, behavior: 'instant' });
          const roof = document
            .querySelector('.patient-header')!
            .getBoundingClientRect().bottom;
          const times = spots.filter((id) => {
            const box = document.querySelector(id)!.getBoundingClientRect();
            return box.height > 0 && box.bottom > roof && box.top < innerHeight;
          }).length;
          most.times = Math.max(most.times, times);
          if (top === 0) most.first = times;
        }
        return most;
      });
      expect(seen).toEqual({ times: 1, first: 1 });
    });

  for (const [width, height] of [
    [320, 568],
    [375, 812],
    [1280, 800]
  ] as const)
    test(`${width}px：載入中只寫一次、只唸一次，讀完後版面不動`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height });
      await openBooking(page);
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      await page.route('**/v1/slots**', async (route) => {
        await held;
        await route.fallback();
      });
      await page.reload();
      const services = page.locator('#patient-services');
      await expect(services).toContainText('載入中');
      await page.evaluate(() => document.fonts.ready);
      const main = page.locator('#patient-main');
      const words = /載入|正在準備/g;
      // 畫面上看得到的（不算只給報讀的那一句）。
      const shown = await main.evaluate((node) => {
        const walk = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
        const found: string[] = [];
        while (walk.nextNode()) {
          const { parentElement, nodeValue } = walk.currentNode;
          if (
            /載入|正在準備/.test(nodeValue ?? '') &&
            parentElement!.checkVisibility() &&
            parentElement!.closest('.visually-hidden') === null
          )
            found.push(nodeValue!.trim());
        }
        return found;
      });
      expect(shown).toEqual(['載入中']);
      expect((await main.ariaSnapshot()).match(words)).toHaveLength(1);
      const places = () =>
        page.evaluate(() =>
          [
            '[data-booking-step="1"]',
            '#service-choice-heading',
            '#patient-services',
            '.patient-footer'
          ].map((selector) => {
            const { top, height } = document
              .querySelector(selector)!
              .getBoundingClientRect();
            return [Math.round(top + scrollY), Math.round(height)];
          })
        );
      const before = await places();
      release();
      await expect(services).toContainText('選時段');
      expect(await places()).toEqual(before);
    });

  for (const theme of ['light', 'warm', 'dark'] as const)
    test(`${theme} 主題：國籍兩格的框和輸入框同樣深`, async ({ page }) => {
      await page.addInitScript(
        (value) => localStorage.setItem('beauessence_theme', value),
        theme
      );
      await openBooking(page);
      await toForm(page);
      const line = (target: Locator) =>
        target.evaluate((node) => {
          const style = getComputedStyle(node);
          return `${style.borderTopWidth} ${style.borderTopColor}`;
        });
      const field = await line(page.locator('#patient-phone'));
      for (const choice of await page.locator('.choice-row label').all())
        await expect.poll(() => line(choice)).toBe(field);
    });

  /** 框的內緣到字最近的距離（左右）；沒有左右框線就是 -1。 */
  const room = (target: Locator) =>
    target.evaluate((node) => {
      const words = document.createRange();
      words.selectNodeContents(node);
      const [box, text] = [node, words].map((it) => it.getBoundingClientRect());
      const { borderLeftWidth, borderRightWidth } = getComputedStyle(node);
      if (parseFloat(borderLeftWidth) * parseFloat(borderRightWidth) === 0)
        return -1;
      return Math.min(text!.left - box!.left, box!.right - text!.right);
    });
  for (const width of [320, 375])
    test(`${width}px、文字 200%：國籍與日期的字不貼框，必填的星號不單獨一行`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 812 });
      await openBooking(page);
      await toSlots(page);
      await doubleText(page);
      const dates = page.locator('[data-slot-date]');
      for (const day of await dates.all())
        expect(await room(day)).toBeGreaterThanOrEqual(4);
      await page.locator('[data-patient-slot]').first().click();
      const choices = page.locator('.choice-row label');
      await expect(choices).toHaveCount(2);
      for (const choice of await choices.all())
        expect(await room(choice)).toBeGreaterThanOrEqual(12);
      // 星號是樣式畫的，不在文字裡：整塊的行數不能比文字多一行。
      const rows = await page
        .locator('#synthetic-confirmation-text')
        .evaluate((node) => {
          const words = document.createRange();
          words.selectNodeContents(node);
          return [node, words].map(
            (it) =>
              new Set(
                [...it.getClientRects()]
                  .filter((rect) => rect.width > 0)
                  .map((rect) => Math.round(rect.bottom / 8))
              ).size
          );
        });
      expect(rows[0]).toBe(rows[1]);
      expect(await overflow(page)).toBeLessThanOrEqual(0);
    });

  for (const width of [320, 375])
    test(`${width}px、文字 200%：讀不到時段的標題不留一個字，電話按鈕的號碼不拆開`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 812 });
      await openBooking(page, { failReads: true });
      const card = page.locator('#patient-status');
      await expect(card).toContainText('現在讀不到可以約的時間');
      await doubleText(page);
      for (const phrase of ['現在讀不到', '可以約的', '時間'])
        expect(await rowsOf(card.locator('strong'), phrase), phrase).toBe(1);
      const call = card.locator('a.button');
      expect(await rowsOf(call, '02-2577-1314')).toBe(1);
      expect(await room(call)).toBeGreaterThanOrEqual(8);
      expect(await overflow(page)).toBeLessThanOrEqual(0);
    });
});

// 零星小瑕疵（W-20261227-small-leftovers）。
test.describe('客人預約頁的零星小瑕疵', () => {
  const box = async (target: Locator) => (await target.boundingBox())!;
  const style = (target: Locator, property: string, pseudo?: string) =>
    target.evaluate(
      (node, [name, part]) =>
        getComputedStyle(node, part || null).getPropertyValue(name!),
      [property, pseudo ?? '']
    );

  test('第二步：寬版日期在左、時段在右；手機照舊上下排', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await openBooking(page);
    await toSlots(page);
    const dates = page.locator('#patient-slot-dates');
    const slots = page.locator('#patient-slots');
    await expect
      .poll(async () => {
        const [left, right] = [await box(dates), await box(slots)];
        return right.x - (left.x + left.width);
      })
      .toBeGreaterThan(0);
    expect((await box(slots)).y).toBeLessThan(
      (await box(dates)).y + (await box(dates)).height
    );
    await page.setViewportSize({ width: 390, height: 844 });
    expect((await box(slots)).y).toBeGreaterThan(
      (await box(dates)).y + (await box(dates)).height - 1
    );
    expect(await overflow(page)).toBeLessThanOrEqual(0);
  });

  test('第二步：步驟列有卡片底；深色主題頁首照樣有大葉子', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await openBooking(page);
    await toSlots(page);
    await expect(page.locator('.booking-stepper')).not.toHaveCSS(
      'background-color',
      'rgba(0, 0, 0, 0)'
    );
    await page.evaluate(
      () => (document.documentElement.dataset.theme = 'dark')
    );
    await expect
      .poll(() => style(page.locator('body'), 'background-image', '::after'))
      .toContain('booking-band.svg');
  });

  test('選了初診，圖示的底色和卡片分得出來', async ({ page }) => {
    await openBooking(page);
    await toSlots(page);
    await page.locator('[data-booking-back="1"]').click();
    const card = page.locator('[data-booking-type="initial"]');
    const icon = card.locator('.service-icon');
    await expect
      .poll(async () => {
        const [a, b] = [
          await style(icon, 'background-color'),
          await style(card, 'background-color')
        ];
        // 只差白與淡綠看不出是底色。
        const light = (color: string) =>
          color
            .match(/\d+/g)!
            .slice(0, 3)
            .reduce((sum, value) => sum + Number(value), 0);
        return Math.abs(light(a) - light(b));
      })
      .toBeGreaterThan(200);
  });

  test('改期、取消完成不掛步驟列', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await openPatientRescheduleControls(page);
    await pickRescheduleSlot(page, 'last');
    await page.getByRole('button', { name: '確認改期' }).click();
    const heading = page.locator('#booking-complete-heading');
    const stepper = page.locator('.booking-stepper');
    await expect(heading).toHaveText('預約已改期');
    await expect(stepper).toBeHidden();
    await page.locator('[data-managed-cancel]').click();
    await page.getByRole('button', { name: '確認取消' }).click();
    await expect(heading).toHaveText('預約已取消');
    await expect(stepper).toBeHidden();
  });

  test('漏填：送出鈕下面列出要補哪幾項，補一項少一項', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openBooking(page);
    await toForm(page);
    const list = page.locator('.patient-lacks');
    await page.locator('#confirm-patient-booking').click();
    await expect(list).toHaveText('要補：姓名、國籍、電話、生日、勾選框');
    await page.locator('#patient-name').fill('林怡君');
    await page.locator('#synthetic-confirmation').check();
    await expect(list).toHaveText('要補：國籍、電話、生日');
    await chooseNationality(page);
    await page.locator('#patient-phone').fill('0912345678');
    await fillBirthDate(page, { month: '04', day: '18' });
    await page.locator('#patient-note').click();
    await expect(list).toHaveCount(0);
  });

  test('漏填後改走回診：看不到的欄位不說要補；改回初診又和紅字一樣多', async ({
    page
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openBooking(page, {
      posts: [{ status: 503, code: 'SERVICE_UNAVAILABLE' }]
    });
    const left = page.locator('.patient-left');
    const lacks = page.locator('.patient-lacks');
    const status = page.locator('#patient-submit-status');
    const submit = page.locator('#confirm-patient-booking');
    const back = async () => {
      await page.locator('[data-booking-back="2"]').click();
      await page.locator('[data-booking-back="1"]').click();
    };
    await toForm(page);
    await submit.click();
    await expect(status).toContainText('還沒送出');
    await expect(lacks).toContainText('姓名、國籍');

    await back();
    await toReturnForm(page);
    await expect(page.locator('#patient-identity-section')).toBeHidden();
    await expect(lacks).toHaveCount(0);
    await expect(left).toHaveCount(0);
    await expect(status).toBeEmpty();
    await submit.click();
    await expect(status).toContainText('還不確定有沒有約成');
    await expect(lacks).toHaveCount(0);
    await expect(left).toHaveCount(0);

    // 改回初診：表單又出現，寫的和畫面上的紅字一樣。
    await back();
    await page.getByRole('button', { name: '改約初診' }).click();
    await toForm(page);
    await expect(page.locator('#patient-identity-section')).toBeVisible();
    const same = async () => {
      const errors = page
        .locator('#patient-booking-form .field-error')
        .filter({ visible: true });
      await expect(left).toHaveCount((await errors.count()) > 0 ? 1 : 0);
      if ((await errors.count()) > 0) {
        await expect(left).toHaveText(`還差 ${await errors.count()} 項`);
        expect((await lacks.textContent())!.split('、')).toHaveLength(
          await errors.count()
        );
      }
    };
    await same();
    await submit.click();
    await expect(lacks).toHaveText('要補：姓名、國籍、電話、生日、勾選框');
    await same();
  });

  test('漏填後改走回診，查別筆查不到又選回初診：「還差」和「要補」跟著紅字回來', async ({
    page
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await openBooking(page);
    const left = page.locator('.patient-left');
    const lacks = page.locator('.patient-lacks');
    await toForm(page);
    await page.locator('#synthetic-confirmation').check();
    await page.locator('#confirm-patient-booking').click();
    await expect(left).toHaveText('還差 4 項');
    await page.locator('[data-booking-back="2"]').click();
    await page.locator('[data-booking-back="1"]').click();
    await toReturnForm(page);
    await expect(left).toHaveCount(0);

    await page.route('**/v1/return-lookup', (route) =>
      route.fulfill({
        status: 404,
        json: { error: { code: 'NOT_FOUND', message: '查無此人' } }
      })
    );
    await page.locator('#booking-management-open').click();
    await fillLookup(page);
    await expect(page.locator('#booking-lookup-status')).toContainText(
      '找不到符合的預約'
    );
    await page.locator('#booking-management-close').click();
    await page.locator('[data-booking-type="initial"]').click();
    if (!(await page.locator('[data-booking-step="3"]').isVisible())) {
      await page.locator('#patient-services [data-service]').first().click();
      await page.locator('[data-patient-slot]').first().click();
    }
    await expect(page.locator('#patient-identity-section')).toBeVisible();
    await expect(
      page.locator('#patient-booking-form .field-error').filter({
        visible: true
      })
    ).toHaveCount(4);
    await expect(left).toHaveText('還差 4 項');
    await expect(lacks).toHaveText('要補：姓名、國籍、電話、生日');
  });

  for (const [name, choose, confirm, done] of [
    [
      '改期',
      (page: Page) => pickRescheduleSlot(page, 'last'),
      '確認改期',
      '預約已改期'
    ],
    [
      '取消',
      (page: Page) => page.locator('[data-managed-cancel]').click(),
      '確認取消',
      '預約已取消'
    ]
  ] as const)
    for (const [width, height] of [
      [320, 568],
      [390, 664]
    ] as const) {
      /** 按下確認、結果還沒回來就關掉視窗；回傳的函式讓結果回來。 */
      const closeEarly = async (page: Page) => {
        await page.setViewportSize({ width, height });
        // 不約今天：今天的過了 10:00 就不能再自己改。
        await openBooking(page, { slots: openSlots('2027-01-13', 30) });
        await toReturnForm(page);
        await page.locator('#confirm-patient-booking').click();
        const heading = page.locator('#booking-complete-heading');
        await expect(heading).toBeVisible();
        const id = 'appointment_synthetic_0099';
        let answer = () => {};
        const answered = new Promise<void>((resolve) => (answer = resolve));
        await page.route(
          new RegExp(`/v1/bookings/${id}/(?:reschedule|cancel)$`),
          async (route) => {
            await answered;
            await route.fulfill({
              json: {
                appointmentId: id,
                status: name === '取消' ? 'cancelled' : 'confirmed',
                startsAt: '2027-01-15T07:00:00.000Z'
              }
            });
          }
        );
        await page.locator('#booking-result-manage').click();
        await choose(page);
        await page.getByRole('button', { name: confirm }).click();
        await expect(page.locator('#booking-lookup-status')).toContainText(
          `正在${name}`
        );
        await page.locator('#booking-management-close').click();
        await expect(page.locator('#booking-management-dialog')).toBeHidden();
        return async () => {
          answer();
          await expect(heading).toHaveText(done);
        };
      };
      const top = (page: Page, selector: string) =>
        page
          .locator(selector)
          .first()
          .evaluate((node) => node.getBoundingClientRect().top);

      test(`${name}還沒回來就關掉視窗、沒有捲走：完成標題不藏在頁首後面（${width}px）`, async ({
        page
      }) => {
        const arrive = await closeEarly(page);
        await arrive();
        const under = await page.evaluate(
          () =>
            document
              .querySelector('#booking-complete-heading')!
              .getBoundingClientRect().top -
            document.querySelector('.patient-header')!.getBoundingClientRect()
              .bottom
        );
        expect(under).toBeGreaterThanOrEqual(0);
        expect(await top(page, '#booking-complete-heading')).toBeLessThan(
          height / 2
        );
      });

      for (const where of ['剛捲過卡片', '捲到頁尾'] as const)
        test(`${name}還沒回來就關掉視窗、${where}：眼前的內容留在原地（${width}px）`, async ({
          page
        }) => {
          const arrive = await closeEarly(page);
          const link = '.patient-footer a';
          await page.locator(link).first().focus();
          await page.evaluate((end) => {
            const card = document
              .querySelector('.booking-complete')!
              .getBoundingClientRect();
            window.scrollTo({
              top: end
                ? document.documentElement.scrollHeight
                : window.scrollY + card.bottom - 120,
              behavior: 'instant'
            });
          }, where === '捲到頁尾');
          const before = await top(page, link);
          await arrive();
          await expect(page.locator(link).first()).toBeFocused();
          expect(Math.abs((await top(page, link)) - before)).toBeLessThan(1.5);
        });
    }

  test('文字 200%、寬 800：步驟圓圈一樣大、一樣高', async ({ page }) => {
    await page.setViewportSize({ width: 800, height: 900 });
    await openBooking(page);
    await toSlots(page);
    await doubleText(page);
    await expect
      .poll(() =>
        page.locator('.booking-stepper li span').evaluateAll((circles) =>
          circles.map((circle) => {
            const { top, width, height } = circle.getBoundingClientRect();
            return `${Math.round(top)} ${Math.round(width - height)}`;
          })
        )
      )
      .toEqual(Array(3).fill(expect.stringMatching(/^\d+ 0$/)));
  });

  test('文字 200%、320 寬：標題最後一行不只剩一個字，電話和星號不落單', async ({
    page
  }) => {
    await page.setViewportSize({ width: 320, height: 800 });
    await openBooking(page);
    await toForm(page);
    await doubleText(page);
    await page.locator('#confirm-patient-booking').click();
    await expect
      .poll(() =>
        style(
          page.locator('#synthetic-confirmation-text'),
          'position',
          '::after'
        )
      )
      .toBe('absolute');
    const call = page.locator('.patient-contact-phone');
    await expect(call).toBeVisible();
    const [icon, number] = [
      await box(call.locator('svg')),
      await box(call.locator('span'))
    ];
    expect(icon.x + icon.width).toBeLessThan(number.x + 1);
    expect(await rowsOf(call, '02-2577-1314')).toBe(1);
    await expect(
      page.locator('#patient-booking-form').locator('..').locator('h2')
    ).toHaveCSS('text-wrap', 'balance');
    for (const phone of await page
      .locator('.patient-footer .phone-number')
      .all())
      expect(await rowsOf(phone, '-')).toBe(1);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
  });

  test('1024 寬：資訊卡的「（免付費）」和「2樓」不單獨一行', async ({
    page
  }) => {
    await page.setViewportSize({ width: 1024, height: 768 });
    await openBooking(page);
    await toSlots(page);
    await page.locator('[data-booking-back="1"]').click();
    const facts = page.locator('.booking-facts');
    await expect.poll(() => rowsOf(facts, '0800-000-913（免付費）')).toBe(1);
    expect(await rowsOf(facts, '光復北路112號2樓')).toBe(1);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
  });

  test('送出結果不明：寫明不會重複，離開了就來電', async ({ page }) => {
    await openBooking(page, {
      posts: [{ status: 503, code: 'SERVICE_UNAVAILABLE' }]
    });
    await send(page);
    await expect(page.locator('#patient-submit-status')).toContainText(
      '不會重複；離開了請來電 02-2577-1314。'
    );
  });

  for (const width of [320, 1280])
    test(`${width}px 確認框：放棄在前、執行在後（左右或上下），焦點順序一致`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 812 });
      await openBooking(page);
      await lookup(page);
      const buttons = page.locator('.confirm-dialog[open] button');
      const check = async (safe: string, run: string) => {
        await expect(buttons).toHaveText([safe, run]);
        const [first, second] = [
          await box(buttons.first()),
          await box(buttons.last())
        ];
        if (width === 320)
          expect(second.y).toBeGreaterThan(first.y + first.height - 1);
        else expect(second.x).toBeGreaterThan(first.x + first.width - 1);
        await expect(buttons.first()).toBeFocused();
        await page.keyboard.press('Tab');
        await expect(buttons.last()).toBeFocused();
        await buttons.first().click();
      };
      await page.getByRole('button', { name: '取消這筆預約' }).click();
      await check('保留預約', '確認取消');
      await pickRescheduleSlot(page, 'last');
      await check('不改期', '確認改期');
    });
});

test.describe('照片對照後的排版修正', () => {
  // 日期、星期、欄位名、短標題：放不下就整組換行，不從中間拆開。
  for (const [width, percent] of [
    [320, 100],
    [320, 200],
    [375, 200],
    [390, 200],
    [1024, 200]
  ] as const)
    test(`${width}px、文字 ${percent}%：短詞整組換行`, async ({ page }) => {
      const broken: string[] = [];
      const whole = async (selector: string, words: string[]) => {
        const target = page.locator(selector).locator('visible=true').first();
        await expect(target).toBeVisible();
        for (const word of words)
          if ((await rowsOf(target, word)) !== 1)
            broken.push(`${selector}：${word}`);
      };
      await page.setViewportSize({ width, height: 800 });
      await openBooking(page);
      await expect(page.locator('#booking-management-open')).toBeEnabled();
      if (percent > 100) await doubleText(page, percent);
      const footer = () =>
        whole('#patient-env-boundary', ['內部測試頁面', '非正式上線']);
      await footer();
      await whole('#patient-title', ['線上', '門診預約']);
      await whole('#booking-type-heading', ['這次是初診', '還是回診？']);
      await whole('#patient-preview-warning', [
        '真實患者或',
        '健康資料；',
        '姓名、',
        '出生月日。'
      ]);

      await toSlots(page);
      if (width < 1024)
        await whole('[data-step-progress]', ['第 2 步，', '共 3 步']);
      await whole('#slot-choice-heading', ['選擇日期', '與時段']);
      for (const day of ['週三', '週四', '週五', '週六'])
        await whole(`#patient-slot-dates > span:has-text("${day}")`, [day]);
      await whole('#active-slot-date-label', ['1月6日', '星期三', '3 個時段']);

      await page.locator('[data-patient-slot]').first().click();
      await whole('#confirmation-heading', ['填寫', '基本資料']);
      await whole('#patient-test-note', ['真實患者或', '健康資料。']);
      await whole('.field-label:has-text("想先告訴")', [
        '想先告訴',
        '診所的事',
        '（選填）'
      ]);
      await page.locator('#confirm-patient-booking').click();
      await whole('.patient-lacks', [
        '姓名、',
        '國籍、',
        '電話、',
        '生日、',
        '勾選框'
      ]);

      await page.evaluate(() => sessionStorage.clear());
      await openBooking(page);
      await expect(page.locator('#booking-management-open')).toBeEnabled();
      if (percent > 100) await doubleText(page, percent);
      await lookup(page);
      await whole('#booking-management-heading', ['查詢／', '取消回診']);
      await expandReschedule(page);
      await whole('.booking-lookup-reschedule h3', ['改到什麼', '時候？']);
      await whole('.booking-lookup-reschedule h3 + p', [
        '原本：',
        '1月14日',
        '（四）',
        '15:00'
      ]);
      await whole('.slot-day', ['1月6日', '星期三', '3 個時段']);
      await pickRescheduleSlot(page, 'last');
      await whole('.confirm-dialog[open] h2', ['改期這筆', '預約？']);
      await whole('.confirm-dialog[open] .button-primary', ['確認改期']);
      await page.getByRole('button', { name: '不改期' }).click();
      expect(broken).toEqual([]);
      expect(await overflow(page)).toBeLessThanOrEqual(0);
    });

  for (const width of [320, 390, 1280])
    test(`${width}px 漏填：紅框和欄位下面的驚嘆號，離字一樣遠`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await openBooking(page);
      await toForm(page);
      await page.locator('#confirm-patient-booking').click();
      /** 驚嘆號右緣到第一個字的距離。 */
      const gap = (selector: string) =>
        page.locator(selector).evaluate((node) => {
          const mark = getComputedStyle(node, '::before');
          const px = (name: string) => parseFloat(mark.getPropertyValue(name));
          const range = document.createRange();
          range.selectNodeContents(node);
          const text = range.getClientRects()[0]!.left;
          // 自成一欄的（absolute）從左緣量；排在字前面的，距離就是它的右邊距。
          return mark.position === 'absolute'
            ? text -
                node.getBoundingClientRect().left -
                px('left') -
                px('width')
            : px('margin-right');
        });
      for (const theme of ['light', 'warm', 'dark']) {
        await page.evaluate((name) => {
          document.documentElement.dataset.theme = name;
        }, theme);
        const field = await gap('#patient-name-error');
        expect(field, theme).toBeGreaterThan(5);
        expect
          .soft(await gap('#patient-submit-status'), theme)
          .toBeCloseTo(field, 0);
      }
    });

  for (const [width, height] of [
    [390, 568],
    [390, 844],
    [1024, 768],
    [1280, 600],
    [1280, 800]
  ] as const)
    test(`${width}×${height} 改期、取消完成：卡片和頁首的距離和前兩步一樣`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height });
      await page.goto('/booking');
      const identity = {
        phone: '0977000222',
        birth: { month: '04', day: '18' }
      };
      /** 頁首（手機第二、三步沒有）下緣到最上面那一塊的距離。 */
      const gap = () =>
        page.evaluate(() => {
          const top = [
            ...document.querySelectorAll<HTMLElement>(
              '.booking-stepper, [data-step-progress], .booking-panel'
            )
          ]
            .filter((block) => block.offsetHeight > 0)
            .map((block) => block.getBoundingClientRect().top);
          const header = document.querySelector('.patient-header')!;
          return Math.round(
            Math.min(...top) - header.getBoundingClientRect().bottom
          );
        });
      if (width > 768) {
        await toSlots(page);
        await expect.poll(gap).toBe(20);
        await page.locator('[data-booking-back="1"]').click();
      }
      await createPatientInitialBooking(page, {
        name: '測試患者甲',
        ...identity
      });
      // 完成頁捲到定位之後才去改期，和客人一樣。
      const y = () => page.evaluate(() => window.scrollY);
      await expect.poll(y).toBeGreaterThan(100);
      let last = -1;
      await expect
        .poll(async () => last === (last = await y()), { intervals: [200] })
        .toBe(true);
      await makeLatestBookingSelfCancellable(page);
      await lookupBooking(page, identity);
      await pickRescheduleSlot(page, 'last');
      // Chromium 打開視窗時頁面會回到最上面；不回去的瀏覽器也要停對位置。
      await page.evaluate(() => window.scrollTo(0, 120));
      await page.getByRole('button', { name: '確認改期' }).click();
      const heading = page.locator('#booking-complete-heading');
      await expect(heading).toHaveText('預約已改期');
      const close = page.locator('#booking-management-close');
      await close.click();
      await expect(close).toBeHidden();
      await expect.poll(gap, '改期').toBe(20);
      await page.locator('#booking-management-open').click();
      await page.locator('[data-managed-cancel]').click();
      await page.getByRole('button', { name: '確認取消' }).click();
      await expect(heading).toHaveText('預約已取消');
      await close.click();
      await expect(close).toBeHidden();
      await expect.poll(gap, '取消').toBe(20);
    });

  for (const [width, wide] of [
    [1023, false],
    [1024, true]
  ] as const)
    test(`${width}px：${wide ? '寬版' : '窄版'}（第二步${wide ? '兩欄' : '上下排'}）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await openBooking(page);
      await toSlots(page);
      const box = async (selector: string) =>
        (await page.locator(selector).boundingBox())!;
      const [dates, slots] = [
        await box('#patient-slot-dates'),
        await box('#patient-slots')
      ];
      expect(slots.x > dates.x + dates.width).toBe(wide);
      await page.locator('[data-booking-back="1"]').click();
      const tops = await page
        .locator('.booking-facts > li')
        .evaluateAll((facts) =>
          facts.map((fact) => Math.round(fact.getBoundingClientRect().top))
        );
      expect(tops).toHaveLength(4);
      expect(new Set(tops).size).toBe(wide ? 1 : 2);
    });
});
