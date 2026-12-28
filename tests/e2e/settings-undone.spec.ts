import type { Locator, Page } from '@playwright/test';

import { initialState } from '../../apps/web/public/modules/state-schema.js';
import { serve } from './support/followup.js';
import { finishGoogle, serveSignIn } from './support/google-sign-in.js';
import { expect, test } from './support/test';
import { doubleText, settle } from './support/text-size.js';
import { pressAtFloor, said, saysUndone } from './support/undone.js';
import { login, settingsReady, showPanel } from './support/workbench.js';

// 按了、沒照按的做到，畫面一定要說。每一格（哪一顆 × 為什麼沒做到）都用 saysUndone 檢查；
// 一條測試把同一顆按鈕的每一格走完，哪一格沒說都會列出來。

type Answer = 'ok' | 'offline' | 'broken' | 'taken' | 'orphans' | 'expired';
const ORPHANS =
  '有 1 筆預約落在要關閉的時段（12/31 14:00），已到診的請先按完成，其他請先改期或取消。';

async function routes(page: Page) {
  const net = {
    /** 存草稿、捨棄都要重讀時段才算完。 */
    slots: 'ok' as Answer,
    publish: 'ok' as Answer,
    notice: 'ok' as Answer,
    noticeRead: 'ok' as Answer,
    /** 扣住還沒回答的那幾個。 */
    gate: Promise.resolve(),
    now: {
      publishedVersion: 1,
      publishedAt: '2030-10-16T05:00:00.000Z',
      schedule: structuredClone(initialState().schedule)
    },
    hold() {
      const { promise, resolve } = Promise.withResolvers<void>();
      net.gate = promise;
      return resolve;
    },
    /** 別人先發布了新版。 */
    othersPublish() {
      net.now = structuredClone(net.now);
      net.now.publishedVersion += 1;
      net.now.schedule.weeklyAvailability.pop();
    }
  };
  const answer = (route: import('@playwright/test').Route, how: Answer) =>
    how === 'offline'
      ? route.abort()
      : how === 'broken'
        ? route.fulfill({ status: 503, json: {} })
        : how === 'expired'
          ? route.fulfill({
              status: 401,
              json: { error: { code: 'AUTHENTICATION_REQUIRED' } }
            })
          : how === 'orphans'
            ? route.fulfill({
                status: 409,
                json: {
                  error: {
                    code: 'CONFLICT',
                    reason: 'SCHEDULE_ORPHANS_APPOINTMENTS',
                    message: ORPHANS
                  }
                }
              })
            : route.fulfill({
                status: 409,
                json: { error: { code: 'CONFLICT', message: '版本不對。' } }
              });
  await page.route('**/v1/slots*', async (route) => {
    await net.gate;
    return net.slots === 'ok' ? route.fallback() : answer(route, net.slots);
  });
  await page.route('**/v1/schedule', (route) =>
    route.fulfill({ json: net.now })
  );
  await page.route('**/v1/schedule/publish', async (route) => {
    await net.gate;
    if (net.publish !== 'ok') return answer(route, net.publish);
    const { schedule, expectedVersion } = route.request().postDataJSON();
    // 和伺服器一樣：版本不對就不收。
    if (expectedVersion !== net.now.publishedVersion)
      return answer(route, 'taken');
    net.now = {
      ...net.now,
      schedule,
      publishedVersion: net.now.publishedVersion + 1
    };
    return route.fulfill({
      json: {
        publishedVersion: net.now.publishedVersion,
        publishedAt: '2030-10-16T06:00:00.000Z'
      }
    });
  });
  await page.route('**/v1/announcement**', async (route) => {
    if (route.request().method() === 'GET')
      return net.noticeRead === 'ok'
        ? route.fulfill({
            json: {
              status: 'draft',
              title: '原本的標題',
              body: '內容',
              revision: 1
            }
          })
        : answer(route, net.noticeRead);
    return answer(route, net.notice);
  });
  return net;
}
type Net = Awaited<ReturnType<typeof routes>>;

const publishButton = (page: Page) => page.locator('#publish-schedule');
const discardButton = (page: Page) => page.locator('#discard-schedule');
const answerDialog = (page: Page, name: string) =>
  page.locator('.confirm-dialog').getByRole('button', { name }).click();

let extra = 0; // 每次加不一樣的，才真的有東西要存、要發布
/** 每次不一樣、又不和原本的重疊的一小段。 */
const early = () => {
  const at = (minutes: number) =>
    `0${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`;
  const from = (extra++ % 50) * 10;
  return [at(from), at(from + 5)] as const;
};
/**
 * 背景的重讀先讀完，接下來的才是按的這一下遇到的。重讀和「加入」同時在做、別人剛好發布，是另一件
 * （傳輸層，不在這裡）。
 */
const readOver = async (page: Page) => {
  await page.evaluate(() => document.getElementById('sync-refresh')!.click());
  await expect(page.locator('#sync-said')).not.toBeEmpty();
};

/** 有還沒發布的修改，底部那一塊在；背景也沒有還在讀的。 */
async function draft(page: Page) {
  await readOver(page);
  if (!(await publishButton(page).isEnabled())) {
    await page
      .locator('#exception-date')
      .fill(`2030-11-${10 + (extra++ % 20)}`);
    await page.locator('#exception-kind').selectOption('closed');
    await page.locator('#date-exception-form [type="submit"]').click();
  }
  await expect(publishButton(page)).toBeEnabled();
  await readOver(page);
}
async function open(page: Page, [width, height]: readonly [number, number]) {
  await page.setViewportSize({ width, height });
  await serve(page);
  const net = await routes(page);
  await page.clock.setFixedTime(new Date('2030-10-16T14:00:00+08:00'));
  await login(page, 'admin', {
    fresh: true,
    path: '/staff?internalTestBooking=1'
  });
  await showPanel(page, 'schedule-section');
  await settingsReady(page);
  await draft(page);
  return net;
}
const done = (page: Page) =>
  expect(page.getByText(/^(儲存中|發布中|捨棄中)…$/)).toHaveCount(0);

const publish = async (page: Page) => {
  await pressAtFloor(publishButton(page));
  await answerDialog(page, '發布營業時間');
};
const discard = async (page: Page) => {
  await pressAtFloor(discardButton(page));
  await answerDialog(page, '捨棄草稿');
};

type Entry = {
  /** 沒做到時開頭說的。 */
  says: string;
  /** 填好；`wrong` 是填錯的幾種。 */
  fill: (page: Page) => Promise<void>;
  button: (page: Page) => Locator;
  press?: (page: Page) => Promise<void>;
  wrong?: Record<string, (page: Page) => Promise<void>>;
};
const span = (name: string, from: string, to: string) => async (page: Page) => {
  await page.locator(`#${name}-start`).fill(from);
  await page.locator(`#${name}-end`).fill(to);
};
const pickDay = async (page: Page, on = true) => {
  const day = page.locator('#schedule-section .weekday-picker input').first();
  if ((await day.isChecked()) !== on)
    await page
      .locator('#schedule-section .weekday-picker .st-chip')
      .first()
      .click();
};
const ENTRIES: Record<string, Entry> = {
  '每週時段的「加入」': {
    says: '還沒加入',
    fill: async (page) => {
      await pickDay(page);
      await span('weekly', ...early())(page);
    },
    button: (page) => page.locator('#weekly-form [type="submit"]'),
    wrong: {
      沒選星期: (page) => pickDay(page, false),
      結束比開始早: async (page) => {
        await pickDay(page);
        await span('weekly', '11:00', '10:00')(page);
      },
      和原本的重疊: async (page) => {
        const row = page.locator('#schedule-weekly [data-weekly-row]').first();
        const day = (await row.getAttribute('data-weekly-row'))!.split(':')[0];
        await page
          .locator('.weekday-picker .st-chip', {
            has: page.locator(`#weekday-${day}`)
          })
          .click();
        await span('weekly', '00:00', '23:59')(page);
      }
    }
  },
  '每週時段的「改成這個時間」': {
    says: '還沒改',
    fill: async (page) => {
      const cancel = page.locator('#weekly-edit-cancel');
      if (await cancel.isVisible()) await cancel.click();
      await page.locator('#schedule-weekly [data-weekly-row]').last().click();
      await span('weekly', ...early())(page);
    },
    button: (page) => page.locator('#weekly-form [type="submit"]'),
    wrong: {
      結束比開始早: async (page) => {
        await ENTRIES['每週時段的「改成這個時間」']!.fill(page);
        await span('weekly', '11:00', '10:00')(page);
      }
    }
  },
  '特別的日子的「加入」': {
    says: '還沒加入',
    fill: async (page) => {
      await page.locator('#exception-date').fill('2030-12-30');
      await page.locator('#exception-kind').selectOption('closed');
    },
    button: (page) => page.locator('#date-exception-form [type="submit"]'),
    wrong: {
      加開的時間沒填: async (page) => {
        await page.locator('#exception-date').fill('2030-12-30');
        await page.locator('#exception-kind').selectOption('extra_open');
        await span('exception', '', '')(page);
      }
    }
  },
  '某天某段不開放的「加入」': {
    says: '還沒加入',
    fill: async (page) => {
      await page.locator('#closure-date').fill('2030-12-30');
      await span('closure', '14:00', '15:00')(page);
    },
    button: (page) => page.locator('#closure-form [type="submit"]'),
    wrong: {
      結束比開始早: async (page) => {
        await page.locator('#closure-date').fill('2030-12-30');
        await span('closure', '15:00', '14:00')(page);
      }
    }
  },
  '固定不開放時間的「加入」': {
    says: '還沒加入',
    fill: (page) => page.locator('#blocked-initial').fill('14:00'),
    button: (page) =>
      page.locator('[data-blocked-kind="initial"] [type="submit"]')
  },
  '「刪除」': {
    says: '未刪除',
    fill: async () => {},
    button: (page) =>
      page.locator('#schedule-weekly [data-remove-weekly]').first(),
    press: async (page) => {
      await pressAtFloor(
        page.locator('#schedule-weekly [data-remove-weekly]').first()
      );
      await answerDialog(page, '刪除');
    }
  }
};
const pressEntry = async (page: Page, entry: Entry) => {
  await entry.fill(page);
  await (entry.press?.(page) ?? pressAtFloor(entry.button(page)));
};

for (const size of [
  [390, 844],
  [1280, 800]
] as const) {
  test.describe(`按了沒做到，畫面一定要說（${size.join('×')}）`, () => {
    for (const [name, entry] of Object.entries(ENTRIES))
      test(name, async ({ page }) => {
        test.slow();
        const net = await open(page, size);
        for (const [why, fill] of Object.entries(entry.wrong ?? {})) {
          await fill(page);
          const before = await said(page);
          await pressAtFloor(entry.button(page));
          await saysUndone(page, `${name} × 填錯：${why}`, before, [
            entry.says
          ]);
        }
        for (const [why, how] of [
          ['斷線', 'offline'],
          ['伺服器錯誤', 'broken']
        ] as const) {
          net.slots = how;
          const before = await said(page);
          await pressEntry(page, entry);
          await done(page);
          await saysUndone(page, `${name} × ${why}`, before, [entry.says]);
          net.slots = 'ok';
        }
        // 發布或捨棄還沒有結果：先不收，有了結果以後兩件事都要看得到。
        for (const [doing, start, ends] of [
          [
            '發布',
            publish,
            [
              ['斷線', 'offline', '未發布'],
              ['被擋', 'orphans', '還不能發布'],
              ['做好了', 'ok', '營業時間已發布']
            ]
          ],
          [
            '捨棄',
            discard,
            [
              ['斷線', 'offline', '未能捨棄'],
              ['做好了', 'ok', '已捨棄']
            ]
          ]
        ] as const)
          for (const [end, how, result] of ends) {
            await draft(page);
            const release = net.hold();
            net[doing === '發布' ? 'publish' : 'slots'] = how;
            await start(page);
            await expect(page.getByText(`${doing}中…`)).toBeVisible();
            const before = await said(page);
            await pressEntry(page, entry);
            await saysUndone(
              page,
              `${name} × ${doing}還沒有結果（後來${end}）`,
              before,
              [entry.says]
            );
            const waiting = await said(page);
            release();
            await done(page);
            await saysUndone(
              page,
              `${name} × ${doing}還沒有結果，後來${end}`,
              waiting,
              [entry.says, result]
            );
            net.publish = net.slots = 'ok';
          }
        await draft(page);
        await entry.fill(page);
        const before = await said(page);
        net.othersPublish();
        await pressEntry(page, entry);
        await done(page);
        await saysUndone(page, `${name} × 別人先發布了`, before, [entry.says]);
      });

    // 兩筆存草稿會排隊、都存好（settings-pages）；這裡是後按的那一下沒做到，前一筆才存好。
    test('前一筆還在存', async ({ page }) => {
      const net = await open(page, size);
      const first = ENTRIES['特別的日子的「加入」']!;
      const weekly = ENTRIES['每週時段的「加入」']!;
      for (const [end, how, wrong] of [
        ['存好了', 'ok', '結束比開始早'],
        ['斷線', 'offline', '沒選星期']
      ] as const) {
        await page.locator('#exception-date').fill('2030-12-30');
        net.slots = how;
        const release = net.hold();
        await pressAtFloor(first.button(page));
        await expect(page.getByText('儲存中…')).toBeVisible();
        await weekly.wrong![wrong]!(page);
        const before = await said(page);
        await pressAtFloor(weekly.button(page));
        await saysUndone(page, '填錯 × 前一筆還在存', before, [weekly.says]);
        release();
        await done(page);
        await saysUndone(page, `填錯 × 前一筆還在存，後來${end}`, before, [
          weekly.says
        ]);
        net.slots = 'ok';
      }
      const release = net.hold();
      await pressEntry(page, first);
      await expect(page.getByText('儲存中…')).toBeVisible();
      await showPanel(page, 'communications-section');
      const title = page.locator('#announcement-title');
      await expect(title).toHaveValue('原本的標題');
      net.notice = 'broken';
      const before = await said(page);
      const save = page.locator('#announcement-form [type="submit"]');
      await pressAtFloor(save);
      await expect(save).toBeEnabled();
      release();
      await done(page);
      await saysUndone(
        page,
        '「儲存公告」 × 存草稿還在存，後來存好了',
        before,
        ['公告沒有存到']
      );
    });

    test('「重試」：存草稿、發布、捨棄、公告', async ({ page }) => {
      test.slow();
      const net = await open(page, size);
      const retry = page.getByRole('button', { name: '重試' }).last();
      const again = async (cell: string) => {
        for (const how of ['offline', 'broken'] as const) {
          net.slots = net.publish = net.notice = how;
          for (const times of ['', '（再一次）']) {
            const before = await said(page);
            await retry.click();
            await done(page);
            await saysUndone(
              page,
              `${cell}的「重試」 × ${how === 'offline' ? '斷線' : '伺服器錯誤'}${times}`,
              before
            );
          }
        }
        net.slots = net.publish = net.notice = 'ok';
      };
      net.slots = 'offline';
      await pressEntry(page, ENTRIES['特別的日子的「加入」']!);
      await done(page);
      await again('存草稿');
      // 又按了一次「加入」、還沒有結果，再按舊的「重試」。
      const release = net.hold();
      await pressEntry(page, ENTRIES['特別的日子的「加入」']!);
      await expect(page.getByText('儲存中…')).toBeVisible();
      const before = await said(page);
      await retry.click();
      await saysUndone(page, '存草稿的「重試」 × 同一筆還在存', before);
      release();
      await expect
        .soft(page.locator('#status'))
        .toHaveText('這一天加好了，還沒發布。');

      net.publish = 'offline';
      await publish(page);
      await done(page);
      await again('發布');
      net.slots = 'offline';
      await discard(page);
      await done(page);
      await again('捨棄');

      await showPanel(page, 'communications-section');
      await expect(page.locator('#announcement-title')).toHaveValue(
        '原本的標題'
      );
      net.notice = 'offline';
      await pressAtFloor(page.locator('#announcement-form [type="submit"]'));
      await done(page);
      await again('公告');
    });

    test('「發布」「放棄」', async ({ page }) => {
      const net = await open(page, size);
      for (const [why, how] of [
        ['斷線', 'offline'],
        ['伺服器錯誤', 'broken'],
        ['還有客人約在那個時間', 'orphans']
      ] as const) {
        net.publish = how;
        const before = await said(page);
        await publish(page);
        await done(page);
        await saysUndone(page, `「發布」 × ${why}`, before);
      }
      net.publish = 'ok';
      for (const [why, how] of [
        ['斷線', 'offline'],
        ['伺服器錯誤', 'broken']
      ] as const) {
        await draft(page);
        net.slots = how;
        const before = await said(page);
        await discard(page);
        await done(page);
        await saysUndone(page, `「放棄」 × ${why}`, before);
        net.slots = 'ok';
      }
      await draft(page);
      const before = await said(page);
      await pressAtFloor(publishButton(page));
      net.othersPublish();
      await answerDialog(page, '發布營業時間');
      await done(page);
      await saysUndone(page, '「發布」 × 別人先發布了', before);
    });

    test('「儲存公告」', async ({ page }) => {
      const net = await open(page, size);
      await showPanel(page, 'communications-section');
      const title = page.locator('#announcement-title');
      await expect(title).toHaveValue('原本的標題');
      const save = page.locator('#announcement-form [type="submit"]');
      const cell = async (why: string, also?: string[]) => {
        const before = await said(page);
        await pressAtFloor(save);
        await done(page);
        await saysUndone(page, `「儲存公告」 × ${why}`, before, also);
      };
      await title.fill('標題😀');
      await cell('填錯：標題有表情符號');
      await title.fill('我的標題');
      await page.locator('#announcement-body').fill('內容\t');
      await cell('填錯：內容有 tab');
      await page.locator('#announcement-body').fill('內容');
      net.notice = 'offline';
      await cell('斷線');
      net.notice = 'broken';
      await cell('伺服器錯誤');
      net.notice = 'expired';
      await cell('登入過期');
      net.notice = 'taken';
      await cell('別人先改過');
      await title.fill('標題😀');
      await cell('填錯（再一次）');
      await title.fill('我的標題');
      net.noticeRead = 'offline';
      await cell('別人先改過、又讀不到那一版');
      // 發布還沒有結果時換過來存公告、沒存成；發布的結果不能把它蓋掉。
      for (const [end, how, result] of [
        ['斷線', 'offline', '未發布'],
        ['做好了', 'ok', '營業時間已發布']
      ] as const) {
        await showPanel(page, 'schedule-section');
        const release = net.hold();
        net.publish = how;
        await publish(page);
        await expect(publishButton(page)).toHaveText('發布中…');
        await showPanel(page, 'communications-section');
        net.notice = 'broken';
        const before = await said(page);
        await pressAtFloor(save);
        await expect(save).toBeEnabled();
        await saysUndone(page, '「儲存公告」 × 發布還沒有結果、斷線', before);
        const waiting = await said(page);
        release();
        await done(page);
        await expect(page.locator('#status')).toContainText(result);
        // 公告那一句在發布的結果出來以前就有了，這裡看的是還在不在。
        await saysUndone(
          page,
          `「儲存公告」 × 發布還沒有結果，後來發布${end}`,
          waiting,
          ['公告沒有存到', result]
        );
      }
    });

    test('登入過期', async ({ page }) => {
      test.slow();
      await page.setViewportSize({ width: size[0], height: size[1] });
      await page.clock.install({ time: new Date('2030-10-16T09:00:00+08:00') });
      await serve(page);
      await routes(page);
      const signIn = await serveSignIn(page);
      await page.goto('/staff?internalTestBooking=1#schedule-section');
      await settingsReady(page);
      await draft(page);
      const card = page.getByRole('main', { name: '請重新登入' });
      const add = ENTRIES['特別的日子的「加入」']!;
      for (const [name, ready, press, says] of [
        [
          '特別的日子的「加入」',
          () => add.fill(page),
          () => pressAtFloor(add.button(page)),
          '還沒加入'
        ],
        [
          '「發布」',
          () => pressAtFloor(publishButton(page)),
          () => answerDialog(page, '發布營業時間'),
          '未發布'
        ],
        [
          '「放棄」',
          () => pressAtFloor(discardButton(page)),
          () => answerDialog(page, '捨棄草稿'),
          '未能捨棄'
        ]
      ] as const) {
        await draft(page);
        await ready();
        const before = await said(page);
        signIn.expired = true;
        await press();
        await expect(card).toBeVisible();
        await expect(card).toContainText('登入過期了');
        await card.getByRole('button', { name: '重新登入，接著填' }).click();
        await finishGoogle(page);
        await expect(page.locator('.app-shell')).toBeVisible();
        await expect(card).toHaveCount(0);
        await done(page);
        await saysUndone(page, `${name} × 登入過期`, before, [says]);
      }
    });
  });
}

for (const [what, press, starts] of [
  [
    '發布',
    async (page: Page, net: Net) => {
      net.publish = 'orphans';
      await publish(page);
      await done(page);
    },
    '還不能發布'
  ],
  [
    '刪除',
    async (page: Page, net: Net) => {
      net.hold();
      await publish(page);
      await expect(page.getByText('發布中…')).toBeVisible();
      await ENTRIES['「刪除」']!.press!(page);
    },
    '未刪除'
  ]
] as const)
  test(`按了沒做到，畫面一定要說：文字放大兩倍時的「${what}」（390×844）`, async ({
    page
  }) => {
    const net = await open(page, [390, 844]);
    await doubleText(page);
    await settle(page);
    const before = await said(page);
    await press(page, net);
    await saysUndone(page, `文字 200%「${what}」`, before, [starts]);
  });
