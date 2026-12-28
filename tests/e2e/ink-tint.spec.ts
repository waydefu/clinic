import type { Page } from '@playwright/test';

import { expectInk, mutedInk, setTheme, tintedText } from './support/ink';
import { contact, hours, serve, taipeiDay, visit } from './support/followup';
import { reviewCard } from './support/calendar-review';
import { fillBirthDate, chooseNationality, styled } from './support/patient';
import { expect, test } from './support/test';
import { doubleText } from './support/text-size';
import {
  login,
  openCard,
  openEnded,
  settingsReady,
  showPanel
} from './support/workbench';

// 標題與重點字用淡彩漸層（INK-TINT-2026-12-26）：客人預約頁、工作臺、日曆審核。全部是合成資料。

const SIZES = [
  { width: 390, height: 844 },
  { width: 1280, height: 800 }
] as const;

const overflow = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - innerWidth);

async function toSlots(page: Page) {
  await page.locator('[data-booking-type="initial"]').click();
  await page.locator('#patient-services [data-service]').first().click();
  await expect(page.locator('[data-booking-step="2"]')).toBeVisible();
}

async function toForm(page: Page) {
  await toSlots(page);
  await page.locator('[data-patient-slot]').first().click();
  await expect(page.locator('[data-booking-step="3"]')).toBeVisible();
  // 「需要其他協助？」另外載入，出現後整頁再長高約 220px：等它出現才量。
  await expect(
    page.locator('#patient-contact-options .patient-contact-phone')
  ).toBeVisible();
}

async function book(page: Page) {
  await page.locator('#patient-name').fill('測試患者甲');
  await chooseNationality(page);
  await page.locator('#patient-phone').fill('0912345678');
  await fillBirthDate(page, { month: '05', day: '20' });
  await page.locator('#synthetic-confirmation').check();
  await page.locator('#confirm-patient-booking').click();
  await expect(page.locator('.booking-complete')).toBeVisible();
}

async function openReview(page: Page) {
  const event = (id: string, extra: Record<string, unknown>) => ({
    candidateId: id,
    status: 'pending',
    sourceVersion: 1,
    expectedVersion: 1,
    validationErrors: [],
    createdAt: '2030-09-01T00:00:00.000Z',
    appointmentId: null,
    startsAt: '2030-09-04T06:00:00.000Z',
    endsAt: '2030-09-04T06:30:00.000Z',
    before: null,
    ...extra
  });
  const candidates = [
    event('cand_ink_time', {
      kind: 'update_appointment',
      displayLabel: '診所預約',
      appointmentId: 'appointment_ink_001',
      patientName: '測試患者甲',
      changedFields: ['startsAt', 'endsAt'],
      before: {
        kind: 'appointment',
        displayLabel: '診所預約',
        startsAt: '2030-09-05T07:00:00.000Z',
        endsAt: '2030-09-05T07:30:00.000Z'
      }
    }),
    event('cand_ink_busy', {
      kind: 'create_block',
      displayLabel: '忙碌：會議'
    }),
    event('cand_ink_unknown', {
      kind: 'invalid_format',
      displayLabel: '格式需修正',
      validationErrors: ['title_format_invalid']
    })
  ];
  await page.addInitScript(() => {
    sessionStorage.setItem('calPilotCsrf', 'csrf_test_token');
    sessionStorage.setItem('calPilotRole', 'front_desk');
  });
  await page.route('**/v1/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    const json =
      path === '/v1/calendar-session/me'
        ? { actorId: 'opaque_server_staff', actorRole: 'front_desk' }
        : path === '/v1/calendar-session/client-config'
          ? {
              apiKey: 'test-api-key',
              authDomain: 'example.invalid',
              projectId: 'test-project',
              appId: 'test-app-id'
            }
          : path === '/v1/calendar/status'
            ? {
                health: 'healthy',
                activeSource: null,
                lastSuccessfulSyncAt: new Date().toISOString(),
                nextScheduledSyncAt: null,
                pendingCandidateCount: candidates.length,
                conflictCount: 0,
                expiresAt: '2030-09-30T00:00:00.000Z'
              }
            : path === '/v1/calendar/candidates'
              ? candidates
              : path === '/v1/calendar/availability'
                ? {
                    generatedAt: '2030-09-01T00:00:00.000Z',
                    sourceVersion: 1,
                    blocks: []
                  }
                : /calendar-(takeover-notices|delivery-failures)$/.test(path)
                  ? { items: [], truncated: false }
                  : [];
    return route.fulfill({ json });
  });
  await page.goto('/staff?calendarPilot=1');
  await expect(reviewCard(page, '格式需修正')).toBeVisible();
}

async function openDesk(page: Page) {
  // 固定用星期二到五：休診日的本週頁沒有「今天」那個小標，會量不到。
  const today = [0, 1, 2, 3]
    .map((offset) => taipeiDay(offset))
    .find((day) => [2, 3, 4, 5].includes(new Date(day).getUTCDay()))!;
  const at = (time: string) =>
    new Date(`${today}T${time}:00+08:00`).toISOString();
  const row = (id: string, name: string, time: string, status: string) =>
    visit(id, {
      status,
      startsAt: at(time),
      endsAt: at(time),
      patient: { name, phone: '0912345678', birthMonthDay: '05-20' }
    });
  await page.clock.setFixedTime(new Date(at('14:05')));
  await serve(page, {
    contacts: [
      contact('appointment_ink_a', {
        nextCallOn: today,
        lastOutcome: 'no_answer',
        lastOutcomeAt: hours(-24)
      }),
      contact('appointment_ink_b', { reason: 'overdue' })
    ],
    rows: [
      row('appointment_1', '王美玲', '12:00', 'completed'),
      row('appointment_2', '李佩珊', '13:00', 'no_show'),
      row('appointment_3', '張家豪', '13:30', 'confirmed'),
      row('appointment_4', '蔡雅婷', '14:30', 'arrived'),
      row('appointment_5', '陳小安', '15:00', 'confirmed')
    ]
  });
  await login(page, 'front', {
    fresh: true,
    path: '/staff?internalTestBooking=1'
  });
  await expect(page.locator('#today-list')).toContainText('陳小安');
}

const deskCard = (page: Page, name: string) =>
  page.locator('#today-list [data-appointment-card]').filter({ hasText: name });

for (const size of SIZES)
  test.describe(`${size.width}px 漸層字三個主題都看得清楚，而且只換顏色`, () => {
    test.beforeEach(({ page }) => page.setViewportSize(size));

    test('預約頁：選項目、選時間', async ({ page }) => {
      await page.goto('/booking');
      await styled(page, 'patient-brand');
      await expect(page.locator('[data-booking-type="initial"]')).toBeEnabled();
      await expectInk(page, {
        titles: ['這次是初診', '還是回診？']
      });
      await toSlots(page);
      await expectInk(page, { titles: ['選擇日期', '與時段'] });
    });

    test('預約頁：填資料、完成', async ({ page }) => {
      await page.goto('/booking');
      await styled(page, 'patient-brand');
      await toForm(page);
      await expectInk(page, { titles: ['送出預約'] });
      await book(page);
      await expectInk(page, { titles: [] });
    });

    test('工作臺：今天、打開的卡片', async ({ page }) => {
      await openDesk(page);
      await openEnded(page);
      await openCard(deskCard(page, '陳小安'));
      await expectInk(page, { titles: ['陳小安'], solid: ['未到'] });
    });

    test('工作臺：本週、找預約、回診', async ({ page }) => {
      await openDesk(page);
      for (const [panel, shown, titles] of [
        ['week-section', '陳小安', []],
        ['appointments-section', '陳小安', ['陳小安']],
        ['follow-up-section', '聯絡到了', ['聯絡到了']]
      ] as const) {
        await showPanel(page, panel);
        // 每一頁等自己的樣式下載完才畫內容：先等它出來，再量字。
        await expect(
          page.locator(`#${panel} :text("${shown}")`).first()
        ).toBeVisible();
        if (panel === 'week-section' && size.width < 768)
          await expect(
            page.locator('.wk-today-mark').filter({ hasText: '今天' })
          ).toBeVisible();
        await expectInk(page, { titles: [...titles] });
      }
    });

    test('日曆審核：清單、確認框', async ({ page }) => {
      await openReview(page);
      await expectInk(page, { titles: ['保留診所的時間', '新增忙碌時段'] });
      await page.getByRole('button', { name: '採用 Google 的時間' }).click();
      await expect(page.getByRole('dialog')).toBeVisible();
      await expectInk(page, { titles: ['先不要'] });
    });

    // 其他畫面（今天、本週、找預約、回診、卡片、預約頁）由上面的 expectInk 一起檢查。
    test('設定各頁與日曆審核的步驟單：灰字不套漸層，重點字在護眼主題不變灰', async ({
      page
    }) => {
      await login(page, 'admin');
      await setTheme(page, 'light');
      for (const name of [
        'schedule',
        'accounts',
        'communications',
        'audit',
        'business'
      ]) {
        await showPanel(page, `${name}-section`);
        await settingsReady(page);
        expect(await mutedInk(page), name).toEqual([]);
      }
      await openReview(page);
      await reviewCard(page, '格式需修正')
        .getByRole('button', { name: '客人預約' })
        .click();
      await page.getByRole('button', { name: '已經建好了' }).click();
      await expect(page.locator('dialog [aria-current="step"]')).toBeVisible();
      await setTheme(page, 'light');
      expect(await mutedInk(page), '步驟單').toEqual([]);
    });
  });

test('還不能按的按鈕維持實色，和按得下去的看得出不同', async ({ page }) => {
  /** 不能按的那幾顆裡，還是漸層的字。 */
  const off = (scope: string) =>
    page.locator(scope).evaluateAll((nodes) => ({
      count: nodes.length,
      tinted: nodes
        .flatMap((node) => [node, ...node.querySelectorAll('*')])
        .filter(
          (node) =>
            getComputedStyle(node).backgroundClip.startsWith('text') ||
            /^rgba\(.*, 0\)$/.test(getComputedStyle(node).webkitTextFillColor)
        )
        .map((node) => node.textContent.trim())
    }));
  await openDesk(page);
  await openCard(deskCard(page, '陳小安'));
  const early = '#today-list [aria-disabled="true"]';
  await expect(page.locator(early).filter({ hasText: '爽約' })).toBeVisible();
  for (const theme of ['light', 'dark']) {
    await setTheme(page, theme);
    const { count, tinted } = await off(early);
    expect(count, theme).toBeGreaterThan(0);
    expect(tinted, theme).toEqual([]);
  }
  await page.goto('/booking');
  await styled(page, 'patient-brand');
  const kind = page.locator('[data-booking-type="follow_up"]');
  await expect(page.locator('[data-booking-type="initial"]')).toBeEnabled();
  await expect(kind).toBeDisabled();
  for (const theme of ['light', 'dark']) {
    await setTheme(page, theme);
    expect(await off('[data-booking-type="follow_up"]'), theme).toEqual({
      count: 1,
      tinted: []
    });
  }
});

const PAGES = [
  [
    '預約頁',
    async (page: Page) => {
      await page.goto('/booking');
      await styled(page, 'patient-brand');
      await expect(page.locator('[data-booking-type="initial"]')).toBeEnabled();
    }
  ],
  ['工作臺', openDesk],
  ['日曆審核', openReview]
] as const;

for (const [name, open] of PAGES) {
  test(`${name}：強制高對比、列印時，字退回實色`, async ({ page }) => {
    await open(page);
    for (const theme of ['light', 'dark']) {
      await page.emulateMedia({ forcedColors: null, media: null });
      await setTheme(page, theme);
      expect((await tintedText(page)).length).toBeGreaterThan(0);
      await page.emulateMedia({ forcedColors: 'active' });
      expect(await tintedText(page), `${theme} 強制高對比`).toEqual([]);
      await page.emulateMedia({ forcedColors: null, media: 'print' });
      expect(await tintedText(page), `${theme} 列印`).toEqual([]);
    }
  });

  test(`${name}：320 寬與文字放大 200%，漸層字不伸出畫面、也不被裁掉`, async ({
    page
  }) => {
    await page.setViewportSize({ width: 320, height: 720 });
    await open(page);
    for (const twice of [false, true]) {
      if (twice) await doubleText(page);
      expect(await overflow(page)).toBeLessThanOrEqual(0);
      // 畫漸層的那一塊要包得住自己的字，不然露在外面的字沒有顏色。
      const cut = await page.evaluate(() => {
        const texts = document.createTreeWalker(document, NodeFilter.SHOW_TEXT);
        const found: string[] = [];
        while (texts.nextNode()) {
          const owner = texts.currentNode.parentElement!;
          if (
            !owner.checkVisibility() ||
            owner.closest('.visually-hidden, .cp-sr, .cp-sr-heading') ||
            !/, 0\)$/.test(getComputedStyle(owner).webkitTextFillColor)
          )
            continue;
          let painter: Element = owner;
          while (!getComputedStyle(painter).backgroundClip.startsWith('text'))
            painter = painter.parentElement!;
          const box = painter.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(texts.currentNode);
          for (const piece of range.getClientRects())
            if (
              piece.width > 1 &&
              (piece.left < box.left - 1 || piece.right > box.right + 1)
            )
              found.push(texts.currentNode.textContent!.trim());
        }
        return found;
      });
      expect(cut).toEqual([]);
    }
  });
}

test('選取的文字是實色，標題的螢光筆底線還在', async ({ page }) => {
  await openReview(page);
  const mark = page.locator('.cp-headline mark').first();
  const look = await mark.evaluate((node) => ({
    chosen: getComputedStyle(node, '::selection').webkitTextFillColor,
    face: getComputedStyle(node).backgroundImage
  }));
  expect(look.chosen).not.toMatch(/, 0\)$/);
  // 螢光筆畫在字的下半部：透明到黃色。
  expect(look.face).toMatch(/rgba\([^)]*, 0\)/);
  expect(look.face.match(/linear-gradient/g)!.length).toBe(2);
});
