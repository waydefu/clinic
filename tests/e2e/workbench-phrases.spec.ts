import type { Locator, Page } from '@playwright/test';

import { contact, said, serve, taipeiDay, visit } from './support/followup';
import { linesOf, splitWords as cutWords } from './support/line-breaks';
import { expectSpokenAsShown } from './support/spoken-names';
import {
  doubleText,
  partedNames,
  splitWords,
  strays
} from './support/text-size';
import { expect, test } from './support/test';
import { login, settingsReady, showPanel } from './support/workbench';

// 工作臺的短詞整組換行。WebKit 的 keep-all 在標點、括號旁邊不換行，和 Chromium 不同，
// 所以兩個引擎都要跑。
const at = (time: string, offset = 0) =>
  new Date(`${taipeiDay(offset)}T${time}:00+08:00`).toISOString();

const booking = (
  id: string,
  name: string,
  time: string,
  status: string,
  extra: Record<string, unknown> = {}
) =>
  visit(id, {
    status,
    startsAt: at(time),
    endsAt: at(time),
    patient: { name, phone: '0912345678', birthMonthDay: '05-20' },
    ...extra
  });
const DECIDED = { followUp: { decision: 'not_required', dueAt: null } };
const DAY = () => [
  booking('appointment_1', '王美玲', '12:00', 'completed', DECIDED),
  booking('appointment_2', '張家豪', '12:30', 'completed', DECIDED),
  booking('appointment_3', '李佩珊', '13:00', 'no_show'),
  booking('appointment_4', '劉建國', '13:30', 'cancelled'),
  booking('appointment_5', '蔡雅婷', '14:30', 'arrived'),
  booking('appointment_6', '陳小安', '15:00', 'confirmed'),
  booking('appointment_7', '黃俊傑', '16:00', 'confirmed'),
  booking('appointment_8', '周怡君', '12:15', 'completed')
];

async function open(
  page: Page,
  seed: () => Parameters<typeof serve>[1],
  width: number,
  now: string,
  role: 'front' | 'admin' = 'front'
) {
  await page.setViewportSize({ width, height: 844 });
  await page.clock.setFixedTime(new Date(now));
  await serve(page, seed());
  await login(page, role, {
    fresh: true,
    path: '/staff?internalTestBooking=1'
  });
}

/** 這一頁的內容畫好了：回診與設定那幾頁打開才載入，太早量只量到空殼。 */
async function drawn(page: Page, panel: string) {
  await settingsReady(page);
  if (panel === 'follow-up-section')
    await expect(page.locator('[data-contact-row]').first()).toBeVisible();
  if (panel === 'appointments-section')
    await expect(
      page.locator('#appointments [data-appointment-card]').first()
    ).toBeVisible();
}

/** 從中間斷開的短詞，和自己掉到行首的標點。`sentence` 裡的一般句子不管短詞。 */
const broken = async (page: Page, panel: string, sentence: string) =>
  [
    ...(await splitWords(page, `#${panel}`, sentence)),
    ...(await partedNames(page, `#${panel}`)),
    ...(await strays(
      page,
      `#${panel} :is(h2, h3, h4, p, summary, .contact-meta > *)`
    ))
  ].map((words) => `${panel}：${words}`);

// 日期、時間、欄位名這類短詞不能從中間斷成兩行，放不下就整組換行。
for (const [width, percent] of [
  [320, 100],
  [340, 100],
  [360, 100],
  [320, 200],
  [375, 200],
  [390, 200]
] as const)
  test(`短詞不從中間斷成兩行（${width}px，文字 ${percent}%）`, async ({
    page
  }) => {
    const lastResult = {
      lastOutcome: 'no_answer',
      lastOutcomeAt: at('16:00', -1)
    };
    await open(
      page,
      () => ({
        rows: DAY(),
        contacts: [
          contact('appointment_a', { reason: 'overdue' }),
          contact('appointment_b', lastResult),
          contact('appointment_c', { ...lastResult, nextCallOn: taipeiDay(1) })
        ]
      }),
      width,
      at('14:05')
    );
    await expect(page.locator('#sync-text')).toContainText('14:05');
    if (percent > 100) await doubleText(page, percent);
    const found: string[] = [];
    for (const panel of [
      'overview',
      'week-section',
      'follow-up-section',
      'appointments-section'
    ]) {
      await showPanel(page, panel);
      await drawn(page, panel);
      if (panel === 'week-section') {
        await expect(page.locator('.wk-list')).toBeVisible();
        // 那天可約、不開放的時間也展開來量。
        for (const more of await page.locator('[data-free-more]').all())
          await more.click();
      }
      if (panel === 'overview')
        await page.locator('#today-list [data-ended] summary').first().click();
      found.push(...(await broken(page, panel, '.result-summary')));
    }
    expect(found).toEqual([]);
  });

// 跨年：舊的日期前面有年份，一句裡有兩個日期、括號裡也有日期。
for (const [width, percent] of [
  [320, 100],
  [320, 200],
  [390, 200]
] as const)
  test(`回診頁跨年的句子整組換行（${width}px，文字 ${percent}%）`, async ({
    page
  }) => {
    const year = Number(taipeiDay().slice(0, 4)) - 1;
    const NOON = `${year}-12-31T04:30:00.000Z`;
    const EVE = `${year}-12-30T04:30:00.000Z`;
    const SOON = taipeiDay(4);
    await open(
      page,
      () => ({
        rows: [
          visit('appointment_1', {
            startsAt: NOON,
            endsAt: NOON,
            patient: { name: '黃俊傑', phone: '0912000222' }
          }),
          visit('appointment_2', {
            startsAt: EVE,
            endsAt: EVE,
            patient: { name: '陳小安', phone: '0912000222' },
            followUp: {
              decision: 'required',
              dueAt: at('12:00', 14),
              current: true
            }
          })
        ],
        contacts: [
          contact('appointment_a', { reason: 'overdue', startsAt: NOON }),
          contact('appointment_b', {
            reason: 'rescheduled',
            previousStartsAt: NOON,
            startsAt: at('12:00', 14),
            lastOutcome: 'no_answer',
            lastOutcomeAt: EVE
          }),
          contact('appointment_c', {
            startsAt: EVE,
            lastOutcome: 'call_later',
            lastOutcomeAt: EVE,
            nextCallOn: taipeiDay()
          }),
          contact('appointment_d', {
            startsAt: EVE,
            lastOutcome: 'no_answer',
            lastOutcomeAt: at('16:00', -1),
            nextCallOn: SOON
          })
        ]
      }),
      width,
      at('10:00')
    );
    await showPanel(page, 'follow-up-section');
    const panel = page.locator('#follow-up-section');
    await expect(panel).toContainText(`${said(NOON)} 看完`);
    await panel.getByText('看這 1 位').click();
    await expect(panel).toContainText(
      `下次打電話：${said(at('12:00', 4)).slice(0, -5)}`
    );
    await panel.getByRole('button', { name: '登錄回診' }).click();
    const form = panel.locator('.followup-form');
    await form.locator('select[name="status"]').selectOption('required');
    // 月曆載好之前先佔著位子，說明也在裡面：等換上真的月曆才量。
    await expect(form.locator('.sc:not(.is-hold)')).toBeVisible();
    await expect(form.locator('.sc-note')).toContainText('有底色的日期才能約');
    if (percent > 100) await doubleText(page, percent);
    expect(await broken(page, 'follow-up-section', '.contact-line')).toEqual(
      []
    );
  });

// 「12月28日到2027年1月3日」比整行寬：從「到」的後面換行，不伸到畫面外。
for (const width of [320, 360, 390])
  test(`本週標題的跨年日期不超出畫面（${width}px，文字 200%）`, async ({
    page
  }) => {
    await open(page, () => ({ rows: [] }), width, '2026-12-30T06:00:00.000Z');
    await doubleText(page);
    await showPanel(page, 'week-section');
    const range = page.locator('#week-range');
    await expect(range).toHaveText('12月28日到2027年1月3日');
    const box = (await range.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    for (const part of await range.locator('span').all())
      expect(
        (await part.boundingBox())!.x + (await part.boundingBox())!.width
      ).toBeLessThanOrEqual(width);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth)
    ).toBeLessThanOrEqual(width);
  });

for (const [width, percent] of [
  [360, 100],
  [390, 100],
  [400, 100],
  [360, 200],
  [390, 200]
] as const)
  test(`建立預約選日期的說明，標點不掉到行首（${width}px，文字 ${percent}%）`, async ({
    page
  }) => {
    await open(page, () => ({ rows: DAY() }), width, at('14:05'));
    await showPanel(page, 'booking-section');
    await expect(
      page.locator('#booking-section .sc:not(.is-hold)')
    ).toBeVisible();
    await expect(page.locator('#booking-section .sc-note')).toContainText(
      '有底色的日期才能約'
    );
    if (percent > 100) await doubleText(page, percent);
    expect(await strays(page, '#booking-section .sc-note')).toEqual([]);
  });

for (const width of [360, 375])
  test(`找預約：名字六個字時，電話不拆開（${width}px）`, async ({ page }) => {
    await open(
      page,
      () => ({
        rows: [booking('appointment_1', '歐陽志明宏達', '15:00', 'confirmed')]
      }),
      width,
      at('14:05')
    );
    await showPanel(page, 'appointments-section');
    const phone = '#appointments .appt-phone';
    await expect(page.locator(phone)).toHaveText('0912345678');
    expect(await linesOf(page, phone, '0912345678')).toBe(1);
  });

// 標題、欄位名、說明裡的「30 分」和引號裡的按鈕名：放得下就不拆。負責人的帳號才看得到營業時間。
for (const [width, percent] of [
  [320, 100],
  [360, 100],
  [390, 100],
  [1280, 100],
  [320, 200],
  [360, 200],
  [390, 200]
] as const)
  test(`欄位名、數字和單位、引號裡的按鈕名不拆開（${width}px，文字 ${percent}%）`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.clock.setFixedTime(new Date(at('14:05')));
    await serve(page, {
      rows: DAY(),
      contacts: [
        contact('appointment_a', {
          target: { kind: 'follow_up', id: 'appointment_a' }
        }),
        contact('appointment_b', {
          target: { kind: 'follow_up', id: 'appointment_b' },
          nextCallOn: taipeiDay(3)
        })
      ]
    });
    await login(page, 'admin', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await expect(page.locator('#sync-text')).toContainText('14:05');
    if (percent > 100) await doubleText(page, percent);
    const found: string[] = [];
    for (const panel of [
      'overview',
      'week-section',
      'follow-up-section',
      'appointments-section',
      'booking-section',
      'schedule-section',
      'accounts-section',
      'communications-section',
      'audit-section'
    ]) {
      await showPanel(page, panel);
      await drawn(page, panel);
      if (panel === 'booking-section')
        await expect(page.locator('#booking-consultant-field')).toBeVisible();
      if (panel === 'follow-up-section') {
        await expect(page.locator('[data-also-listed]')).toContainText(
          '也沒約回診：1 位在「要聯絡的客人」，1 位在「之後再打」。'
        );
        expect(await linesOf(page, '[data-also-listed]', '沒約回診')).toBe(1);
        // 「沒接」與「登錄回診」的表單也打開來量。
        await page
          .locator('[data-contact-row]')
          .first()
          .getByRole('button', { name: '沒接' })
          .click();
        await expect(page.locator('[name="nextCallOn"]')).toBeVisible();
        await page.locator('[data-followup-row] button').first().click();
        const form = page.locator('.followup-form').first();
        await form.locator('select[name="status"]').selectOption('required');
        await expect(form.locator('select[name="wait"]')).toBeVisible();
      }
      found.push(
        ...(await partedNames(page, `#${panel}`)).map(
          (word) => `${panel}：${word}`
        )
      );
    }
    expect(found).toEqual([]);
  });

// 短詞怎麼換行，報讀器不該聽得出來：名稱裡不多出空格。
test('每一頁的標題、欄位名、摘要、按鈕，報讀的名稱和畫面上的字一樣', async ({
  page
}) => {
  await open(
    page,
    () => ({
      rows: DAY(),
      contacts: [
        contact('appointment_a', { reason: 'overdue' }),
        contact('appointment_b', {
          lastOutcome: 'no_answer',
          lastOutcomeAt: at('16:00', -1)
        }),
        contact('appointment_c', { nextCallOn: taipeiDay(1) })
      ]
    }),
    390,
    at('14:05'),
    'admin'
  );
  for (const panel of [
    'overview',
    'week-section',
    'follow-up-section',
    'appointments-section',
    'booking-section',
    'schedule-section'
  ]) {
    await showPanel(page, panel);
    await drawn(page, panel);
    if (panel === 'booking-section')
      await expect(page.locator('#booking-items')).toBeVisible();
    if (panel === 'week-section')
      await expect(page.locator('#week-view h3').first()).toBeVisible();
    if (panel === 'follow-up-section') {
      await page.getByRole('button', { name: '登錄回診' }).first().click();
      await expect(page.locator('.followup-form')).toBeVisible();
      await page
        .locator('[data-contact-row]')
        .getByRole('button', { name: '沒接' })
        .first()
        .click();
      await expect(page.locator('[data-contact-form]')).toBeVisible();
    }
    await page.evaluate(() => {
      for (const fold of document.querySelectorAll('details')) fold.open = true;
    });
    expect(await expectSpokenAsShown(page), panel).toBeGreaterThan(0);
  }
});

test('預約頁的標題、欄位名、按鈕，報讀的名稱和畫面上的字一樣', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/booking');
  await expect(
    page.locator('[data-booking-type="follow_up"]').first()
  ).toBeVisible();
  // 每一步的字都在頁面裡，還沒走到的先藏著。
  await page.evaluate(() => {
    for (const part of document.querySelectorAll<HTMLElement>('[hidden]'))
      part.hidden = false;
  });
  // 測試版本的確認句由別的工作改。
  expect(
    await expectSpokenAsShown(page, '#synthetic-confirmation')
  ).toBeGreaterThan(0);
});

/** 從中間斷開的詞。每一個詞都要真的在那裡，才不會什麼都沒量到就算過。 */
async function torn(blocks: Locator, words: string[]) {
  const text = (await blocks.allTextContents()).join('\n');
  expect(words.filter((word) => !text.includes(word))).toEqual([]);
  return cutWords(blocks, words);
}

// 員工最常看的五個地方：日期連著星期、數字連著單位、「更新於」連著時間、常用的詞，都不從
// 中間斷開。放大到整行都放不下日期時，才從月日和星期之間換行。
for (const [width, percent] of [
  [320, 100],
  [390, 100],
  [1024, 100],
  [1280, 100],
  [320, 200],
  [390, 200],
  [1280, 200]
] as const)
  test(`找預約、同步那一行、頂端訊息、發布被擋的原因：詞不從中間斷開（${width}px，文字 ${percent}%）`, async ({
    page
  }) => {
    const REFUSED =
      '這位患者還有一筆回診預約沒處理，現在不能登錄這一次的回診指示。請先把那一筆完成看診、標記爽約或取消，再回來登錄。';
    await open(
      page,
      () => ({
        rows: [
          visit('appointment_1', {
            startsAt: '2026-12-28T02:00:00.000Z',
            endsAt: '2026-12-28T02:30:00.000Z',
            patient: { name: '林淑芬', phone: '0912345678' }
          }),
          visit('appointment_2', {
            startsAt: '2026-12-28T03:00:00.000Z',
            endsAt: '2026-12-28T03:30:00.000Z',
            patient: { name: '黃怡君', phone: '0966123987' },
            followUp: { decision: 'required', dueAt: null, current: true }
          })
        ]
      }),
      width,
      '2026-12-28T06:05:00.000Z',
      'admin'
    );
    const refuse = (path: string, message: string, reason?: string) =>
      page.route(path, (route) =>
        route.request().method() === 'GET'
          ? route.fallback()
          : route.fulfill({
              status: 409,
              json: { error: { code: 'CONFLICT', message, reason } }
            })
      );
    await refuse('**/v1/bookings/appointment_1/**', REFUSED);
    await refuse(
      '**/v1/schedule/publish',
      '有 1 筆預約落在要關閉的時段（12/31 14:00）。',
      'SCHEDULE_ORPHANS_APPOINTMENTS'
    );
    const loud = percent > 100;
    const noSideScroll = async () =>
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth)
      ).toBeLessThanOrEqual(width);
    if (loud) await doubleText(page, percent);
    await showPanel(page, 'schedule-section');
    await settingsReady(page);
    await page.locator('#exception-date').fill('2026-12-31');
    await page.locator('#exception-kind').selectOption('closed');
    await page.locator('#date-exception-form button[type="submit"]').click();
    await page.locator('#publish-schedule').click();
    await page.getByRole('button', { name: '發布營業時間' }).click();
    const blocked = page.locator('#schedule-publish-blocked');
    await expect(blocked).toContainText(
      '有 1 筆預約落在要關閉的時段（12/31 14:00）。'
    );
    expect(
      await torn(blocked, [
        '1 筆',
        '時段',
        ...(loud ? ['（12/31', '14:00）。'] : ['（12/31\u00a014:00）。'])
      ])
    ).toEqual([]);
    await noSideScroll();

    const day = loud ? ['12月28日', '（一）'] : ['12月28日（一）'];

    await showPanel(page, 'appointments-section');
    await drawn(page, 'appointments-section');
    const when = page.locator('#appointments .appt-when');
    await expect(when.filter({ hasText: '稍後再排期' })).toHaveCount(1);
    expect(
      await torn(when, [...day, '10:00', ...(loud ? [] : ['稍後再排期'])])
    ).toEqual([]);

    await showPanel(page, 'follow-up-section');
    await page
      .locator('[data-followup-row="appointment_1"]')
      .getByRole('button', { name: '登錄回診' })
      .click();
    const form = page.locator('[data-follow-up-form="appointment_1"]');
    await form.locator('select[name="status"]').selectOption('not_required');
    await form.locator('.follow-up-submit button').last().click();
    const status = page.locator('#status');
    await expect(status).toHaveText(`林淑芬 12月28日（一）10:00：${REFUSED}`);
    expect(
      await torn(status, [
        ...(loud ? [...day, '10:00：'] : ['12月28日（一）10:00：']),
        ...['患者', '預約', '不能', '登錄', '回診'],
        ...['完成', '看診', '爽約', '取消']
      ])
    ).toEqual([]);
    expect(
      await torn(page.locator('#sync-text'), [
        loud ? '14:05' : '更新於\u00a014:05'
      ])
    ).toEqual([]);
    await noSideScroll();
  });
