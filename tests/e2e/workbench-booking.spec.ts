import type { Locator, Page } from '@playwright/test';

import { expect, test } from './support/test';
import { hours, said, serve, visit, type Seed } from './support/followup';
import { ownFace } from './support/ink';
import { doubleText } from './support/text-size';
import {
  chooseCalendarSlot,
  login,
  setWorkbenchTime,
  showPanel
} from './support/workbench';

// 建立預約頁：打開到送出的每一步，以及伺服器拒絕時話寫在哪裡、焦點去哪裡。

const submit = (page: Page) =>
  page.locator('#booking-form button[type="submit"]');
const chip = (page: Page, group: string, value: string) =>
  page.locator(`#booking-${group} [value="${value}"]`);

async function openOnline(page: Page, seed: Seed = {}, slots?: object[]) {
  const server = await serve(page, seed);
  if (slots !== undefined)
    await page.route('**/v1/slots', (route) =>
      route.fulfill({ json: { slots } })
    );
  await login(page, 'front', {
    fresh: true,
    path: '/staff?internalTestBooking=1'
  });
  await showPanel(page, 'booking-section');
  await expect(page.locator('#booking-form')).toBeVisible();
  return server;
}

async function fillIdentity(page: Page, name = '合成客人甲') {
  await page.locator('#booking-name').fill(name);
  await page.locator('#booking-phone').fill('0912000999');
  await page.locator('#booking-birth-month').fill('5');
  await page.locator('#booking-birth-day').fill('20');
  await chip(page, 'nationality', 'domestic').check();
}

async function fillVisit(page: Page) {
  await page.locator('#booking-items [data-booking-item]').first().check();
  await chip(page, 'notice-channel', 'phone').check();
}

const bookings = (server: Awaited<ReturnType<typeof serve>>) =>
  server.posted.filter((item) => item.path === '/v1/bookings');

const due = (id: string, name: string, days: number) =>
  visit(id, {
    patient: { name, phone: '0912000222' },
    followUp: { decision: 'required', dueAt: hours(24 * days), current: true }
  });

test.describe('填表', () => {
  test('膠囊用鍵盤就能選，送出的內容和用滑鼠一樣', async ({ page }) => {
    const server = await openOnline(page);
    await chooseCalendarSlot(page.locator('#slots'));
    await fillIdentity(page);

    // 單選組：方向鍵換選項，Tab 一次就離開整組。
    await chip(page, 'nationality', 'domestic').focus();
    await page.keyboard.press('ArrowRight');
    await expect(chip(page, 'nationality', 'foreign')).toBeChecked();
    await page.keyboard.press('ArrowLeft');
    await expect(chip(page, 'nationality', 'domestic')).toBeChecked();
    await page.keyboard.press('Tab');
    const first = page.locator('#booking-items [data-booking-item]').first();
    await expect(first).toBeFocused();
    await page.keyboard.press('Space');
    await expect(first).toBeChecked();
    await chip(page, 'notice-channel', 'front_desk').focus();
    await page.keyboard.press('Space');
    await page.keyboard.press('ArrowRight');
    await expect(chip(page, 'notice-channel', 'phone')).toBeChecked();
    await page.locator('#booking-note').focus();
    await page.keyboard.press('Enter');

    await expect(page.locator('#booking-done')).toContainText(
      /約好了，.+合成客人甲/
    );
    expect(bookings(server)).toHaveLength(1);
    expect(bookings(server)[0]!.body).toMatchObject({
      bookingKind: 'initial',
      noticeChannel: 'phone',
      intake: {
        name: '合成客人甲',
        phone: '0912000999',
        birthDate: '--05-20',
        nationality: 'domestic'
      }
    });
    expect(bookings(server)[0]!.body).not.toHaveProperty('preLaunchPatient');
    // 一般的建立預約不接手任何日曆事件。
    expect(bookings(server)[0]!.body).not.toHaveProperty('calendarCandidateId');
  });

  for (const [width, height] of [
    [390, 844],
    [1280, 800]
  ] as const)
    test(`用 Tab 走過每一欄，底部的條不蓋住正在填的欄位（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height });
      await openOnline(page);
      // 月曆載入後會把下面的欄位往下推：等它好了才開始量。
      await expect(page.locator('#slots')).not.toContainText('載入月曆中');
      await page.locator('#booking-name').focus();
      const seen: string[] = [];
      for (let step = 0; step < 30; step += 1) {
        const at = await page.evaluate(async () => {
          // 讓開遮擋是在聚焦後的下一個畫面做的。
          for (let frame = 0; frame < 3; frame += 1)
            await new Promise((done) => requestAnimationFrame(done));
          const field = document.activeElement as HTMLElement;
          const dock = document.querySelector('#booking-dock')!;
          if (dock.contains(field)) return undefined;
          const shown = (
            field.closest('.tag-option') ?? field
          ).getBoundingClientRect();
          return {
            id: field.id || (field as HTMLInputElement).name,
            covered: shown.bottom - dock.getBoundingClientRect().top,
            above: shown.top
          };
        });
        if (at === undefined) break;
        seen.push(at.id);
        expect(at.covered, at.id).toBeLessThanOrEqual(0);
        expect(at.above, at.id).toBeGreaterThanOrEqual(0);
        await page.keyboard.press('Tab');
      }
      expect(seen).toEqual(
        expect.arrayContaining([
          'booking-phone',
          'nationality',
          'booking-note',
          'booking-consultant',
          'noticeChannel'
        ])
      );
    });

  for (const { width, height } of [
    { width: 375, height: 812 },
    { width: 1280, height: 800 }
  ])
    test(`漏填送出：最前面那一欄連同紅字整塊看得到，底部的條與導覽列不蓋住（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height });
      await openOnline(page);
      await expect(page.locator('#slots [data-sc-month]')).toBeVisible();
      // 第一個錯處整塊的上緣不高過畫面，下緣不低過底部的條（或導覽列）。
      const expectClear = async (selector: string) => {
        const box = await page.locator(selector).evaluate((node) => {
          const dock = document.querySelector('#booking-dock')!;
          const tabs = document.querySelector('#workspace-navigation')!;
          const fixed = [dock, tabs].filter((bar) =>
            ['sticky', 'fixed'].includes(getComputedStyle(bar).position)
          );
          const { top, bottom } = node.getBoundingClientRect();
          return {
            top,
            bottom,
            floor: Math.min(
              innerHeight,
              ...fixed
                .map((bar) => bar.getBoundingClientRect())
                .filter((bar) => bar.top > innerHeight / 2)
                .map((bar) => bar.top)
            )
          };
        });
        expect(box.top, selector).toBeGreaterThanOrEqual(0);
        expect(box.bottom, selector).toBeLessThanOrEqual(box.floor);
      };
      const toEnd = () =>
        page.evaluate(() =>
          window.scrollTo({
            top: document.documentElement.scrollHeight,
            behavior: 'instant'
          })
        );
      const miss = async () => {
        await toEnd();
        await submit(page).click();
        await expect(page.locator('#status')).toContainText('還缺');
      };

      await miss();
      await expect(
        page.locator('#slots [data-slot-day][tabindex="0"]')
      ).toBeFocused();
      await expectClear('#booking-slot-group-error');
      await expectClear('#slots [data-sc-month]');

      await chooseCalendarSlot(page.locator('#slots'));
      await miss();
      await expect(page.locator('#booking-name')).toBeFocused();
      await expectClear('.booking-field:has(#booking-name)');

      await fillIdentity(page);
      await page.locator('#booking-birth-day').fill('');
      await miss();
      await expect(page.locator('#booking-birth-day')).toBeFocused();
      await expectClear('.booking-field:has(#booking-birth-day)');

      await page.locator('#booking-birth-day').fill('20');
      await miss();
      await expect(
        page.locator('#booking-items [data-booking-item]').first()
      ).toBeFocused();
      await expectClear('#booking-items');
    });

  test('填到一半去別頁，回來內容還在並說是誰的；清掉重填就全空', async ({
    page
  }) => {
    await openOnline(page);
    await fillIdentity(page, '合成客人乙');
    await showPanel(page, 'overview');
    await showPanel(page, 'booking-section');
    const draft = page.locator('#booking-draft');
    await expect(draft).toContainText(
      '上次填到一半的是 合成客人乙，內容還在。'
    );
    await expect(page.locator('#booking-name')).toHaveValue('合成客人乙');
    await draft.getByRole('button', { name: '清掉重填' }).click();
    await expect(draft).toBeHidden();
    await expect(page.locator('#booking-name')).toHaveValue('');
    await expect(page.locator('#booking-nationality :checked')).toHaveCount(0);
  });

  test('「先不要」：沒填直接回上一頁，填過先問', async ({ page }) => {
    await openOnline(page);
    await showPanel(page, 'week-section');
    await showPanel(page, 'booking-section');
    const leave = page.locator('#booking-leave');
    await leave.click();
    await expect(page.locator('#week-section')).toBeVisible();

    await showPanel(page, 'booking-section');
    await page.locator('#booking-name').fill('合成客人丙');
    await leave.click();
    const dialog = page.locator('.confirm-dialog');
    await dialog.getByRole('button', { name: '繼續填' }).click();
    await expect(page.locator('#booking-name')).toHaveValue('合成客人丙');
    await leave.click();
    await dialog.getByRole('button', { name: '清掉並離開' }).click();
    await expect(page.locator('#week-section')).toBeVisible();
    await showPanel(page, 'booking-section');
    await expect(page.locator('#booking-name')).toHaveValue('');
    await expect(page.locator('#booking-draft')).toBeHidden();
  });

  test('同一支電話已經有預約時，填電話當下就說是哪一筆', async ({ page }) => {
    await openOnline(page, {
      rows: [
        visit('appointment_upcoming', {
          status: 'confirmed',
          startsAt: hours(50),
          endsAt: hours(50.5),
          patient: { name: '合成客人丁', phone: '0912000999' }
        })
      ]
    });
    await page.locator('#booking-phone').fill('0912000999');
    await expect(page.locator('#booking-phone-hint')).toContainText(
      '這支電話已經有預約：合成客人丁'
    );
    await page.locator('#booking-phone').fill('0912000998');
    await expect(page.locator('#booking-phone-hint')).toHaveText('');
  });
});

test.describe('已選的樣子', () => {
  for (const width of [320, 375, 1280])
    test(`已選是淺底加勾，只有「建立預約」用漸層；選了寬度不變、勾不碰字（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await openOnline(page);
      const slots = page.locator('#slots');
      await chooseCalendarSlot(slots);
      const look = async (target: Locator) => ({
        face: await target.evaluate(ownFace),
        ...(await target.evaluate((element) => {
          const style = getComputedStyle(element);
          const mark = getComputedStyle(element, '::before');
          const box = element.getBoundingClientRect();
          // 旋轉 45° 的勾：中心不動，外接範圍是 (寬＋高)／√2。
          const w = parseFloat(mark.width) + parseFloat(mark.borderRightWidth);
          const h =
            parseFloat(mark.height) + parseFloat(mark.borderBottomWidth);
          const half = (w + h) / (2 * Math.SQRT2);
          const x =
            box.left +
            parseFloat(style.borderLeftWidth) +
            parseFloat(mark.left) +
            w / 2;
          const y =
            box.top +
            parseFloat(style.borderTopWidth) +
            parseFloat(mark.top) +
            parseFloat(mark.marginTop) +
            h / 2;
          const texts = document.createTreeWalker(
            element,
            NodeFilter.SHOW_TEXT
          );
          const touching: string[] = [];
          while (texts.nextNode()) {
            const range = document.createRange();
            range.selectNodeContents(texts.currentNode);
            for (const rect of range.getClientRects())
              if (
                rect.width > 0 &&
                x + half > rect.left &&
                x - half < rect.right &&
                y + half > rect.top + rect.height / 4 &&
                y - half < rect.bottom - rect.height / 4
              )
                touching.push(texts.currentNode.textContent!);
          }
          return {
            mark: mark.content,
            inside:
              mark.content === 'none' ||
              (x - half >= box.left && x + half <= box.right),
            touching,
            width: box.width
          };
        }))
      });
      const chosen = {
        face: 'none',
        mark: '""',
        inside: true,
        touching: []
      };
      expect(await look(slots.locator('.sc-day.is-selected'))).toMatchObject(
        chosen
      );
      expect(await look(slots.locator('.slot-chip.is-selected'))).toMatchObject(
        chosen
      );
      for (const input of [
        chip(page, 'kind', 'initial'),
        chip(page, 'nationality', 'domestic'),
        page.locator('#booking-items [data-booking-item]').nth(1),
        chip(page, 'notice-channel', 'front_desk')
      ]) {
        const label = input.locator('xpath=..');
        const before = await look(label);
        await input.check();
        const after = await look(label);
        expect(after).toMatchObject(chosen);
        expect(Math.abs(after.width - before.width)).toBeLessThan(0.5);
      }
      expect((await look(submit(page))).face).toContain('gradient');
    });
});

test.describe('底部的條寫出還缺什麼', () => {
  for (const width of [320, 375, 1280])
    test(`多的時候寫幾項，剩一兩項寫名稱，條不變高（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 812 });
      await openOnline(page);
      const hint = page.locator('#booking-slot-hint');
      const dock = page.locator('#booking-dock');
      const button = submit(page);
      // 條的高度由按鈕決定：說明再長也不比按鈕高。
      const expectLow = async () => {
        const [text, act] = [
          await hint.boundingBox(),
          await button.boundingBox()
        ];
        expect(text!.height).toBeLessThanOrEqual(act!.height);
        expect((await dock.boundingBox())!.height).toBeLessThan(72);
      };
      await expect(hint).toHaveText('還缺時間和 6 項資料');
      await expectLow();
      await page.locator('#booking-name').fill('合成客人甲');
      await expect(hint).toHaveText('還缺時間和 5 項資料');
      await chooseCalendarSlot(page.locator('#slots'));
      await expect(hint).toHaveText(/日（.）\d\d:\d\d，還缺\s5\s項資料$/);
      await expectLow();
      await fillIdentity(page);
      await expect(hint).toHaveText(/\d\d:\d\d，還缺看什麼、告知方式$/);
      await expectLow();
      await fillVisit(page);
      await expect(hint).toHaveText(/\d\d:\d\d 初診$/);
      // 改掉一欄又缺了，馬上寫回來。
      await page.locator('#booking-phone').fill('');
      await expect(hint).toHaveText(/\d\d:\d\d，還缺電話$/);
    });

  for (const width of [320, 375, 1280])
    test(`時段在隔年：條只寫月日、不變高，結果訊息寫出年份（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 812 });
      // 時段先算好、固定住：假伺服器每讀一次就用當下的時間重算，跨過整分鐘會差一分。
      const startsAt = hours(48);
      await openOnline(page, {}, [
        {
          slotId: 'slot_initial_open_first',
          kind: 'initial',
          startsAt,
          available: true
        }
      ]);
      // 不管哪一天跑，都當成今天是時段前一年的最後一天。
      const year = new Date(
        Date.parse(startsAt) + 8 * 3_600_000
      ).getUTCFullYear();
      await setWorkbenchTime(
        page,
        Date.parse(`${year - 1}-12-31T10:00:00+08:00`)
      );
      const hint = page.locator('#booking-slot-hint');
      const dock = page.locator('#booking-dock');
      const low = async () => {
        const text = (await hint.boundingBox())!.height;
        const act = (await submit(page).boundingBox())!.height;
        expect(text).toBeLessThanOrEqual(act);
        expect((await dock.boundingBox())!.height).toBeLessThan(72);
      };
      const when = said(startsAt).replace(/^\d{4}年/, '');
      await chooseCalendarSlot(
        page.locator('#slots'),
        'slot_initial_open_first'
      );
      await expect(page.locator('#slots')).toContainText(
        `已選：${year}年${when}`
      );
      await expect(hint).toHaveText(`${when}，還缺 6\u00a0項資料`);
      await low();
      await fillIdentity(page);
      await expect(hint).toHaveText(`${when}，還缺看什麼、告知方式`);
      await low();
      await fillVisit(page);
      await expect(hint).toHaveText(`${when} 初診`);
      await low();
      await submit(page).click();
      await expect(page.locator('#booking-done')).toContainText(
        `約好了，${year}年${when.slice(0, -5)}`
      );
    });

  test('漏填按了建立：逐項列出缺什麼，變紅字也唸得到，補上跟著減少', async ({
    page
  }) => {
    await openOnline(page);
    const dock = page.locator('#booking-dock');
    const hint = page.locator('#booking-slot-hint');
    const ink = () => hint.evaluate((node) => getComputedStyle(node).color);
    const plain = await ink();
    const lacks = dock.getByRole('group', { name: '還缺的，按了到那一欄' });
    await expect(lacks.getByRole('button')).toHaveCount(0);
    await submit(page).click();
    await expect(page.locator('#booking-name-error')).toBeVisible();
    // 條裡只有件數、送出鍵和每一項的名稱，沒有第二句重複的話。
    const text = (await dock.innerText()).replace(/\s+/g, ' ').trim();
    expect(text).toBe(
      '還缺 7 項 建立預約 時間 姓名 電話 生日 國籍 看什麼 告知方式'
    );
    // 樣式在下一個畫格才套上：量到變了為止。
    await expect.poll(ink).not.toBe(plain);
    // 同一份名單由頁面唯一的公告區唸出來。
    await expect(page.locator('#status')).toHaveText(
      '還缺時間、姓名、電話、生日、國籍、看什麼、告知方式'
    );
    await expect(page.locator('#status')).toHaveAttribute('role', 'status');

    await page.locator('#booking-name').fill('合成客人甲');
    await expect(hint).toHaveText('還缺 6 項');
    // 生日的月、日算一項：只補月份，數字不變。
    await page.locator('#booking-birth-month').fill('5');
    await expect(hint).toHaveText('還缺 6 項');
    await page.locator('#booking-birth-day').fill('20');
    await expect(hint).toHaveText('還缺 5 項');
    await expect(lacks.getByRole('button')).toHaveText([
      '時間',
      '電話',
      '國籍',
      '看什麼',
      '告知方式'
    ]);
    // 選了時段，其他還沒補：仍是紅字。
    await chooseCalendarSlot(page.locator('#slots'));
    await expect(hint).toHaveText(/\d\d:\d\d，還缺\s4\s項$/);
    expect(await ink()).not.toBe(plain);
    await page.locator('#booking-phone').fill('0912000999');
    await chip(page, 'nationality', 'domestic').check();
    await fillVisit(page);
    await expect(hint).toHaveText(/\d\d:\d\d 初診$/);
    await expect.poll(ink).toBe(plain);
    await expect(page.locator('#status')).toBeEmpty();
    await expect(lacks.getByRole('button')).toHaveCount(0);
  });

  for (const [width, height, zoom] of [
    [320, 568, false],
    [390, 844, false],
    [390, 844, true],
    [1280, 800, false]
  ] as const)
    test(`漏填的每一項按了就到那一欄，焦點在欄位上、不被蓋住（${width}×${height}${zoom ? '，字放大兩倍' : ''}）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height });
      await openOnline(page);
      if (zoom) await doubleText(page);
      await submit(page).click();
      const lacks = page.locator('#booking-lacks');
      for (const [name, where] of [
        ['告知方式', '#booking-notice-channel'],
        ['電話', '#booking-phone'],
        ['國籍', '#booking-nationality'],
        ['生日', '#booking-birth-month'],
        ['看什麼', '#booking-items'],
        ['姓名', '#booking-name'],
        ['時間', '#booking-slot-group']
      ] as const) {
        const jump = lacks.getByRole('button', { name, exact: true });
        const size = (await jump.boundingBox())!;
        expect(size.height, name).toBeGreaterThanOrEqual(44);
        expect(size.width, name).toBeGreaterThanOrEqual(44);
        // 用鍵盤按：Enter 不會變成送出。
        await jump.press('Enter');
        await expect(
          page.locator(`${where}:focus, ${where} :focus`),
          name
        ).toHaveCount(1);
        // 聚焦後才讓開底部的條，等它捲好；膠囊與日期量看得到的那一顆。
        await expect
          .poll(
            () =>
              page.evaluate(() => {
                const active = document.activeElement!;
                const seen = active.closest('label.tag-option') ?? active;
                const at = seen.getBoundingClientRect();
                const top = document.elementFromPoint(
                  at.left + at.width / 2,
                  at.top + at.height / 2
                );
                return top !== null && (seen.contains(top) || top === seen);
              }),
            { message: name }
          )
          .toBe(true);
        // 欄位旁邊原本的紅字照舊。
        await expect(page.locator(`${where}-error`)).toBeVisible();
      }
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth - innerWidth
        )
      ).toBeLessThanOrEqual(0);
    });

  test('選了名單上的客人：只算還要填的，不算已經有的資料', async ({ page }) => {
    await openOnline(page, { rows: [due('appointment_due', '合成客人早', 5)] });
    await chip(page, 'kind', 'follow_up').check();
    await page.locator('.booking-rows > li button').click();
    await expect(page.locator('#booking-slot-hint')).toHaveText(
      '還缺時間、告知方式'
    );
  });
});

test.describe('回診', () => {
  test('從名單選一位：醫師希望的日期早的在前，只送患者編號', async ({
    page
  }) => {
    const server = await openOnline(page, {
      rows: [
        due('appointment_later', '合成客人晚', 20),
        due('appointment_sooner', '合成客人早', 5)
      ]
    });
    await chip(page, 'kind', 'follow_up').check();
    const rows = page.locator('.booking-rows > li');
    await expect(rows).toHaveCount(2);
    await expect(rows.first()).toContainText('合成客人早');
    await expect(page.locator('#booking-dock')).toBeHidden();
    await rows.first().getByRole('button').click();
    await expect(page.locator('.booking-known')).toContainText('合成客人早');

    await chooseCalendarSlot(page.locator('#slots'));
    await fillVisit(page);
    await submit(page).click();
    await expect(page.locator('#booking-done')).toContainText(
      /約好了，.+合成客人早.*回診/
    );
    const sent = bookings(server)[0]!.body;
    expect(sent).toMatchObject({
      bookingKind: 'follow_up',
      onBehalfPatientId: 'patient_appointment_sooner',
      noticeChannel: 'phone'
    });
    expect(sent).not.toHaveProperty('intake');
  });

  test('換成初診時，上一位的項目、告知方式與備註清掉', async ({ page }) => {
    await openOnline(page, {
      rows: [due('appointment_due', '合成客人早', 5)]
    });
    await chip(page, 'kind', 'follow_up').check();
    await page.locator('.booking-rows > li button').click();
    await fillVisit(page);
    await page.locator('#booking-note').fill('合成備註');
    await chip(page, 'kind', 'initial').check();
    await expect(
      page.locator('#booking-items [data-booking-item]:checked')
    ).toHaveCount(0);
    await expect(chip(page, 'notice-channel', 'phone')).not.toBeChecked();
    await expect(page.locator('#booking-note')).toHaveValue('');
  });

  test('系統上線前來過的客人：補登基本資料就能約回診', async ({ page }) => {
    const server = await openOnline(page);
    await chip(page, 'kind', 'follow_up').check();
    await page.locator('#booking-source [value="pre_launch"]').check();
    await expect(
      page.locator('#booking-source [value="pre_launch"]')
    ).toBeFocused();
    await expect(page.locator('#booking-patient')).toBeVisible();
    await chooseCalendarSlot(page.locator('#slots'));
    await fillIdentity(page, '合成舊客人');
    await fillVisit(page);
    await submit(page).click();
    await expect(page.locator('#booking-done')).toContainText('合成舊客人');
    const sent = bookings(server)[0]!.body;
    expect(sent).toMatchObject({
      bookingKind: 'follow_up',
      preLaunchPatient: true,
      intake: { name: '合成舊客人', birthDate: '--05-20' }
    });
    expect(sent).not.toHaveProperty('onBehalfPatientId');
  });

  test('本機示範沒有補登這一項', async ({ page }) => {
    await login(page);
    await showPanel(page, 'booking-section');
    await chip(page, 'kind', 'follow_up').check();
    await expect(page.locator('#booking-returning')).toContainText(
      '現在沒有要約回診的客人。'
    );
    await expect(page.locator('#booking-source')).toHaveCount(0);
  });
});

test.describe('伺服器拒絕', () => {
  const refuse = async (
    page: Page,
    error: { code: string; message?: string; reason?: string }
  ) => {
    await openOnline(page, {
      bookingFails: [{ status: error.code === 'CONFLICT' ? 409 : 503, error }]
    });
    await chooseCalendarSlot(page.locator('#slots'));
    await fillIdentity(page);
    await fillVisit(page);
    await submit(page).click();
  };

  test('時段被約走：說明在月曆上方，取消選取，其他內容都在', async ({
    page
  }) => {
    const text = '這個時段剛被預約走或已無法預約，請另選時段。';
    await refuse(page, {
      code: 'CONFLICT',
      reason: 'SLOT_TAKEN',
      message: text
    });
    await expect(page.locator('#booking-slot-group-error')).toContainText(text);
    await expect(page.locator('#booking-slot-hint')).toHaveText('還沒選時間');
    await expect(
      page.locator('#slots [data-slot-day][tabindex="0"]')
    ).toBeFocused();
    await expect(page.locator('#booking-name')).toHaveValue('合成客人甲');

    await chooseCalendarSlot(page.locator('#slots'));
    await submit(page).click();
    await expect(page.locator('#booking-done')).toBeVisible();
  });

  test('電話已經有一筆：焦點回到電話欄，時段還選著', async ({ page }) => {
    const text = '這支手機已有一筆尚未到診的預約。';
    await refuse(page, {
      code: 'CONFLICT',
      reason: 'PHONE_ACTIVE_BOOKING_LIMIT',
      message: text
    });
    const phone = page.locator('#booking-phone');
    await expect(phone).toBeFocused();
    await expect(phone).toHaveAccessibleDescription(text);
    await expect(page.locator('#booking-form-status')).toContainText(
      `沒有建立：${text}`
    );
    await expect(page.locator('#booking-slot-hint')).not.toHaveText(
      '還沒選時間'
    );
  });

  test('連線出問題：寫在底部的條，再按一次就送出', async ({ page }) => {
    await refuse(page, { code: 'SERVICE_UNAVAILABLE' });
    await expect(page.locator('#booking-form-status')).toContainText(
      '不確定有沒有建立：'
    );
    await expect(page.locator('#booking-form-status')).toContainText(
      '請按「重試」，不會重複建立。'
    );
    await expect(page.locator('#booking-form .field-error')).toHaveCount(0);
    await submit(page).click();
    await expect(page.locator('#booking-done')).toBeVisible();
  });

  // 條是彈性排版：字放大時，附著「重試」的那一句不能把自己撐得比條寬。
  test('小手機文字放大兩倍：底部的條裡每一行都不超出條', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 700 });
    await openOnline(page, {
      bookingFails: [{ status: 503, error: { code: 'SERVICE_UNAVAILABLE' } }]
    });
    await doubleText(page);
    const room = (line: string) =>
      page.locator(line).evaluate((node) => {
        const dock = node.closest('#booking-dock')!;
        const { paddingLeft, paddingRight } = getComputedStyle(dock);
        return (
          dock.clientWidth -
          parseFloat(paddingLeft) -
          parseFloat(paddingRight) -
          node.getBoundingClientRect().width
        );
      });
    await submit(page).click();
    await expect(page.locator('#booking-lacks > .button')).toHaveCount(7);
    expect(await room('#booking-lacks')).toBeGreaterThan(-1);
    await chooseCalendarSlot(page.locator('#slots'));
    await fillIdentity(page);
    await fillVisit(page);
    await submit(page).click();
    const status = page.locator('#booking-form-status');
    await expect(status.getByRole('button', { name: '重試' })).toBeVisible();
    expect(await room('#booking-form-status')).toBeGreaterThan(-1);
  });
});
