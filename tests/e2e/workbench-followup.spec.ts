import type { Locator, Page, Route } from '@playwright/test';

import { initialState } from '../../apps/web/public/modules/state-schema.js';
import { inkOf, ownFace, setTheme } from './support/ink';
import { expect, test } from './support/test';
import { textLines } from './support/line-breaks';
import {
  cutOptions,
  doubleText,
  onlyText,
  settle,
  splitWords
} from './support/text-size';
import {
  chooseCalendarSlot,
  chooseWho,
  login,
  openCard,
  openRescheduleFromCard,
  showAllAppointments,
  showPanel,
  waitForScrollIdle
} from './support/workbench';
import {
  said,
  OPENED,
  contact,
  hours,
  open,
  serve,
  taipeiDay,
  visit,
  type Contact
} from './support/followup';

// 回診頁：要聯絡的客人（CONTACT-TASKS-2026-12-17）、登錄回診、約回診。線上模式，伺服器用假的。

const row = (page: Page, id: string) =>
  page.locator(`[data-contact-row="appointment:${id}"]`);
const followRow = (page: Page, id: string) =>
  page.locator(`[data-contact-row="follow_up:${id}"]`);

test.describe('followup page: customers to call', () => {
  const MANY: Contact[] = [
    contact('appointment_a', {
      reason: 'rescheduled',
      consultant: { consultantId: 'consultant_alpha' }
    }),
    contact('appointment_b', {
      nextCallOn: taipeiDay(0),
      lastOutcome: 'no_answer',
      lastOutcomeAt: hours(-24)
    }),
    {
      ...contact('patient_c', { reason: 'follow_up_unbooked' }),
      target: { kind: 'follow_up', id: 'patient_c' }
    },
    contact('appointment_d', { reason: 'overdue' }),
    contact('appointment_e', { nextCallOn: taipeiDay(10) })
  ];

  test('each row says why, who, last result and next day; the due one comes first and the later ones fold', async ({
    page
  }) => {
    await serve(page, {
      contacts: MANY,
      rows: [
        visit('appointment_visit_one'),
        visit('appointment_visit_two', {
          followUp: { decision: 'required', dueAt: null, current: true }
        })
      ]
    });
    await open(page);
    const list = page.locator('#contact-list');
    await expect(list.locator('.contact-row:visible')).toHaveCount(4);
    // 到了「下次哪天打」的排最前面
    await expect(list.locator('.contact-row').first()).toHaveAttribute(
      'data-contact-row',
      'appointment:appointment_b'
    );
    const first = row(page, 'appointment_b');
    await expect(first).toContainText('約好今天打');
    await expect(first).toContainText(
      `診所取消：${said('2026-12-18T06:00:00.000Z')}`
    );
    await expect(first).toContainText('上次：沒接');
    await expect(first.locator('a.followup-tel')).toHaveAttribute(
      'href',
      'tel:0912000111'
    );
    await expect(row(page, 'appointment_a')).toContainText(
      `診所改期：${said('2026-12-18T06:00:00.000Z')} 改到 ${said('2026-12-19T03:00:00.000Z')}`
    );
    await expect(row(page, 'appointment_a')).toContainText('上次：還沒打過');
    await expect(
      row(page, 'appointment_a').locator('select[data-contact-owner]')
    ).toHaveValue('consultant_alpha');
    await expect(followRow(page, 'patient_c')).toContainText(
      '需要回診，還沒約'
    );
    // 四種原因各有自己的圖示，不只靠字和顏色分
    const shapes = await list
      .locator('.contact-row:visible .contact-why > .status-icon')
      .evaluateAll((all) => all.map((mark) => mark.innerHTML));
    expect(shapes).toHaveLength(4);
    expect(new Set(shapes).size).toBe(4);
    // 之後再打：收起來，展開才看得到
    const later = page.locator('[data-contact-later]');
    await expect(later.locator('summary')).toHaveText('看這 1 位');
    await expect(row(page, 'appointment_e')).toBeHidden();
    await later.locator('summary').click();
    await expect(row(page, 'appointment_e')).toBeVisible();
    await expect(row(page, 'appointment_e')).toContainText('下次打電話：');
    // 件數和畫面上一位一位數得到的一樣：要打電話 3（今天要打的、改期或取消的、要約回診的）、
    // 還沒登錄 1、還沒約 1，加起來是側欄的數字；過了時間的不算在裡面，自己一個標籤。
    await expect(page.locator('#follow-up-summary button')).toHaveText([
      '要打 3',
      '沒登錄 1',
      '沒約 1',
      '另有過了時間 1'
    ]);
    await expect(page.locator('#nav-follow-up-count')).toHaveText('5');
    await expect(
      page.locator(
        '#follow-up-section .contact-row:visible [data-contact-outcome="reached"]'
      )
    ).toHaveCount(4); // 3 位現在要打的，加上最後面剛展開的之後再打
  });

  // 名單比樣式先到：以前會先冒出沒有樣式、按了也沒反應的件數按鈕。
  for (const lost of [false, true])
    test(`回診頁的樣式${lost ? '沒下載到' : '還在下載'}時，名單先讀好也不換掉那一句${lost ? '和「重試」' : ''}`, async ({
      page
    }) => {
      let release = () => {};
      const slow = new Promise<void>((resolve) => (release = resolve));
      let answer = () => {};
      const listed = new Promise<void>((resolve) => (answer = resolve));
      let tries = 0;
      await page.route('**/workbench-followup*.css', async (route) => {
        tries += 1;
        if (lost && tries === 1) return route.abort();
        await slow;
        return route.continue();
      });
      await serve(page, {
        contacts: MANY,
        rows: [visit('appointment_v'), visit('appointment_w')]
      });
      await page.route('**/v1/contacts*', async (route) => {
        await listed;
        await route.fallback();
      });
      await login(page, 'front', { path: '/staff?internalTestBooking=1' });
      await page
        .locator('[data-workspace-nav][href="#follow-up-section"]')
        .click();
      const summary = page.locator('#follow-up-summary');
      const said = lost
        ? '回診頁目前無法載入，請檢查網路後再試一次。'
        : '正在載入回診頁…';
      await expect(summary).toContainText(said);
      answer();
      // 側欄的件數換好了，名單就是讀好了。
      await expect(page.locator('#nav-follow-up-count')).toHaveText('5');
      await expect(summary).toContainText(said);
      const jumps = summary.locator('[data-jump]');
      await expect(jumps).toHaveCount(0);
      if (lost) await summary.getByRole('button', { name: '重試' }).click();
      release();
      await expect(jumps.first()).toBeVisible();
      expect(
        (await jumps.first().boundingBox())!.height
      ).toBeGreaterThanOrEqual(44);
    });

  for (const { width, motion } of [
    { width: 320, motion: 'reduce' },
    { width: 1280, motion: 'no-preference' }
  ] as const)
    test(`上面的件數按了就捲到那一段，焦點在標題，不被結果訊息蓋住（${width}px，${motion}）`, async ({
      page
    }) => {
      await page.emulateMedia({ reducedMotion: motion });
      await page.setViewportSize({ width, height: 640 });
      await serve(page, {
        contacts: MANY,
        rows: [
          visit('appointment_v', {
            followUp: { decision: 'required', dueAt: null, current: true }
          }),
          ...['w', 'x', 'y', 'z'].map((id) => visit(`appointment_${id}`))
        ]
      });
      await open(page);
      const summary = page.locator('#follow-up-summary');
      await expect(summary.getByRole('button')).toHaveCount(4);
      // 留一句結果訊息黏在上面：標題要讓開它。
      await page.locator('#status').evaluate((status) => {
        status.textContent = '合成客人a：聯絡到了。';
      });
      for (const [name, title] of [
        ['沒登錄 4', '看完了，還沒登錄醫師指示'],
        ['另有過了時間 1', '過了時間還沒處理的'],
        ['沒約 1', '醫師要他回診，還沒約'],
        ['要打 3', '要聯絡的客人']
      ] as const) {
        const jump = summary.getByRole('button', { name, exact: true });
        const size = (await jump.boundingBox())!;
        expect(size.height).toBeGreaterThanOrEqual(44);
        await jump.click();
        const target = page
          .locator('#follow-up-section')
          .getByText(title, { exact: true });
        await expect(target).toBeFocused();
        if (motion === 'no-preference') await page.waitForTimeout(100);
        await waitForScrollIdle(page);
        const place = await target.evaluate((node) => {
          const at = node.getBoundingClientRect();
          return {
            hit:
              document.elementFromPoint(at.left + 8, at.top + at.height / 2) ===
              node,
            clear:
              at.top -
              document.querySelector('#status')!.getBoundingClientRect().bottom
          };
        });
        expect(place.hit, name).toBe(true);
        expect(place.clear, name).toBeGreaterThanOrEqual(0);
      }
    });

  test('on a 390 wide phone the everyday results share one line and a row stays short', async ({
    page
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await serve(page, { contacts: [contact('appointment_a')] });
    await open(page);
    const item = row(page, 'appointment_a');
    const buttons = item.locator('.contact-acts button:visible');
    await expect(buttons).toHaveText(['更多', '沒接', '聯絡到了']);
    const tops = await buttons.evaluateAll((nodes) =>
      nodes.map((node) => Math.round(node.getBoundingClientRect().top))
    );
    expect(new Set(tops).size).toBe(1);
    expect((await item.boundingBox())?.height).toBeLessThanOrEqual(220);
  });

  test('an overdue row cannot take a result, only “go handle it”', async ({
    page
  }) => {
    await serve(page, {
      contacts: [contact('appointment_d', { reason: 'overdue' })],
      rows: [
        {
          appointmentId: 'appointment_d',
          status: 'confirmed',
          // 一定是昨天以前：「找預約」平常只列今天以後的。
          startsAt: hours(-30),
          endsAt: hours(-29.5),
          bookingKind: 'initial',
          slotId: 'slot_d',
          patientId: 'patient_d',
          serviceId: 'service_snoring',
          patient: { name: '合成客人d', phone: '0912000111' }
        }
      ]
    });
    await open(page);
    const overdue = row(page, 'appointment_d');
    await expect(overdue).toContainText('未到');
    await expect(overdue.locator('[data-contact-outcome]')).toHaveCount(0);
    await overdue.getByRole('button', { name: '去處理這一筆' }).click();
    await expect(page.locator('#appointments-section')).toBeVisible();
    await expect(
      page.locator('[data-appointment-card="appointment_d"]')
    ).toBeVisible();
  });

  test('“reached” ends it; the version goes along, and an appointment never sends openedAt', async ({
    page
  }) => {
    const server = await serve(page, {
      contacts: [contact('appointment_a')]
    });
    await open(page);
    await row(page, 'appointment_a')
      .getByRole('button', { name: '聯絡到了' })
      .click();
    await expect(page.locator('#status')).toContainText('聯絡到了');
    await expect(row(page, 'appointment_a')).toHaveCount(0);
    await expect(page.locator('#contact-list')).toContainText(
      '現在沒有要聯絡的客人。'
    );
    expect(server.posted).toHaveLength(1);
    expect(server.posted[0].path).toBe('/v1/contacts/outcome');
    expect(server.posted[0].body).toMatchObject({
      target: { kind: 'appointment', id: 'appointment_a' },
      expectedRevision: 0,
      outcome: 'reached'
    });
    expect(server.posted[0].body).not.toHaveProperty('openedAt');
    expect(server.posted[0].body.idempotencyKey).toMatch(/^idem_/);
  });

  test('no answer may pick the next day; a follow-up sends its openedAt back', async ({
    page
  }) => {
    const server = await serve(page, {
      contacts: [
        {
          ...contact('patient_c', { reason: 'follow_up_unbooked' }),
          target: { kind: 'follow_up', id: 'patient_c' }
        }
      ]
    });
    await open(page);
    const item = followRow(page, 'patient_c');
    await item.getByRole('button', { name: '沒接' }).click();
    const day = taipeiDay(3);
    await item.locator('input[type="date"]').fill(day);
    await item.getByRole('button', { name: '記下沒接' }).click();
    await expect(page.locator('#status')).toContainText('沒接');
    expect(server.posted[0].body).toMatchObject({
      target: { kind: 'follow_up', id: 'patient_c' },
      expectedRevision: 0,
      openedAt: OPENED,
      outcome: 'no_answer',
      nextCallOn: day
    });
    // 排在三天後：收進「之後再打」
    await expect(page.locator('[data-contact-later] summary')).toHaveText(
      '看這 1 位'
    );
  });

  test('call later needs a day; the answer is recorded with it', async ({
    page
  }) => {
    const server = await serve(page, { contacts: [contact('appointment_a')] });
    await open(page);
    const item = row(page, 'appointment_a');
    await item.getByRole('button', { name: '之後再打' }).click();
    await item.getByRole('button', { name: '記下，之後再打' }).click();
    await expect(item.locator('[data-contact-error]')).toHaveText(
      '請選一個日期。'
    );
    expect(server.posted).toHaveLength(0);
    const day = taipeiDay(5);
    await item.locator('input[type="date"]').fill(day);
    await item.getByRole('button', { name: '記下，之後再打' }).click();
    await expect(page.locator('#status')).toContainText('之後再打');
    expect(server.posted[0].body).toMatchObject({
      outcome: 'call_later',
      nextCallOn: day
    });
  });

  test('do not contact asks first, and backing out sends nothing', async ({
    page
  }) => {
    const server = await serve(page, { contacts: [contact('appointment_a')] });
    await open(page);
    const item = row(page, 'appointment_a');
    await item.getByRole('button', { name: '不要再聯絡' }).click();
    const dialog = page.locator('.confirm-dialog');
    await expect(dialog).toContainText('不要再聯絡');
    await dialog.getByRole('button', { name: '返回' }).click();
    expect(server.posted).toHaveLength(0);
    await item.getByRole('button', { name: '不要再聯絡' }).click();
    await dialog.getByRole('button', { name: '不要再聯絡' }).click();
    await expect(page.locator('#status')).toContainText('不要再聯絡');
    expect(server.posted[0].body.outcome).toBe('do_not_contact');
  });

  test('a version someone else just changed: read again and say so, then the next try carries the new one', async ({
    page
  }) => {
    const server = await serve(page, {
      contacts: [contact('appointment_a')],
      staleOnce: ['appointment_a']
    });
    await open(page);
    const before = server.reads.contacts;
    await row(page, 'appointment_a')
      .getByRole('button', { name: '聯絡到了' })
      .click();
    await expect(page.locator('#status')).toContainText('剛被別人更新');
    await expect.poll(() => server.reads.contacts).toBeGreaterThan(before);
    await row(page, 'appointment_a')
      .getByRole('button', { name: '聯絡到了' })
      .click();
    await expect(row(page, 'appointment_a')).toHaveCount(0);
    expect(server.posted.map((item) => item.body.expectedRevision)).toEqual([
      0, 1
    ]);
  });

  test('who follows: pick one, clear it', async ({ page }) => {
    const server = await serve(page, { contacts: [contact('appointment_a')] });
    await open(page);
    const select = row(page, 'appointment_a').locator(
      'select[data-contact-owner]'
    );
    await expect(select.locator('option')).toHaveText([
      '還沒指派',
      '合成諮詢師甲',
      '合成諮詢師乙'
    ]);
    await select.selectOption('consultant_beta');
    await expect(page.locator('#status')).toContainText('合成諮詢師乙');
    expect(server.posted[0]).toMatchObject({
      path: '/v1/contacts/owner',
      body: { consultantId: 'consultant_beta', expectedRevision: 0 }
    });
    await expect(select).toHaveValue('consultant_beta');
    await select.selectOption('');
    await expect(page.locator('#status')).toContainText('沒人在追');
    expect(server.posted[1].body).toMatchObject({
      consultantId: null,
      expectedRevision: 1
    });
  });

  for (const width of [390, 1280])
    test(`先點到「誰在追」再改：只送一次，不說剛被別人更新（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 844 });
      const server = await serve(page, {
        contacts: [contact('appointment_a')],
        writeDelay: 300
      });
      await open(page);
      const item = row(page, 'appointment_a');
      const select = item.locator('select[data-contact-owner]');
      if (width === 390) await item.locator('[data-contact-more]').click();
      await select.focus();
      await select.selectOption('consultant_beta');
      await expect(page.locator('#status')).toContainText('由合成諮詢師乙追');
      await page.waitForTimeout(500);
      await expect(page.locator('#status')).toContainText('由合成諮詢師乙追');
      expect(server.posted).toHaveLength(1);
      await expect(select).toHaveValue('consultant_beta');
    });

  test('選單停用時箭頭還在，三個主題都一樣', async ({ page }) => {
    await serve(page, { contacts: [contact('appointment_a')] });
    await open(page);
    const select = row(page, 'appointment_a').locator(
      'select[data-contact-owner]'
    );
    for (const theme of ['light', 'dark', 'warm']) {
      const [on, off] = await select.evaluate(
        (node: HTMLSelectElement, name) => {
          document.documentElement.dataset['theme'] = name;
          const arrow = () => getComputedStyle(node).backgroundImage;
          node.disabled = false;
          const enabled = arrow();
          node.disabled = true;
          return [enabled, arrow()];
        },
        theme
      );
      expect(on, theme).toContain('gradient(');
      expect(off, theme).toBe(on);
    }
  });

  test('deactivating a consultant lists the customers and hands them to another, counting both ends', async ({
    page
  }) => {
    const owned = { consultant: { consultantId: 'consultant_alpha' } };
    const server = await serve(page, {
      contacts: [
        contact('appointment_a', owned),
        contact('appointment_b', owned),
        contact('appointment_c', owned),
        contact('appointment_x', {
          consultant: { consultantId: 'consultant_beta' }
        })
      ],
      ownerFail: ['appointment_b']
    });
    await login(page, 'admin', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await showPanel(page, 'accounts-section');
    await page.locator('[data-consultant-toggle="consultant_alpha"]').click();
    const dialog = page.locator('.confirm-dialog');
    await expect(dialog).toContainText('手上有 3 位要追的客人');
    await expect(dialog).toContainText('合成客人a');
    await dialog.locator('select').selectOption('consultant_beta');
    await dialog.getByRole('button', { name: '停用' }).click();
    await expect(page.locator('#status')).toContainText('已停用合成諮詢師甲');
    await expect(page.locator('#status')).toContainText(
      '成功 2 位，沒轉成 1 位'
    );
    const owners = server.posted.filter((item) => item.path.endsWith('/owner'));
    expect(owners.map((item) => item.body.target.id)).toEqual([
      'appointment_a',
      'appointment_b',
      'appointment_c'
    ]);
    for (const item of owners)
      expect(item.body.consultantId).toBe('consultant_beta');
  });

  // #864 schedule-people-2：未到的要先處理預約，這裡改不了也轉不了。
  test('未到的客人：誰在追只顯示名字；停用諮詢師時另外說明', async ({
    page
  }) => {
    const owned = { consultant: { consultantId: 'consultant_alpha' } };
    const server = await serve(page, {
      contacts: [
        contact('appointment_a', owned),
        contact('appointment_b', { ...owned, reason: 'overdue' })
      ]
    });
    await login(page, 'admin', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await showPanel(page, 'follow-up-section');
    await expect(row(page, 'appointment_b')).toContainText(
      '誰在追：合成諮詢師甲'
    );
    await expect(row(page, 'appointment_b').locator('select')).toHaveCount(0);
    await expect(row(page, 'appointment_a').locator('select')).toHaveCount(1);
    // 名字三個主題都是深色字，護眼主題不變灰。
    const owner = row(page, 'appointment_b').locator('.contact-owner b');
    for (const theme of ['light', 'dark', 'warm']) {
      await setTheme(page, theme);
      expect(await inkOf(owner), theme).toBe(
        theme === 'warm' ? '--ink' : '漸層'
      );
    }
    await showPanel(page, 'accounts-section');
    await page.locator('[data-consultant-toggle="consultant_alpha"]').click();
    const dialog = page.locator('.confirm-dialog');
    await expect(dialog).toContainText('手上有 1 位要追的客人');
    await expect(dialog).toContainText('另有 1 位未到，請先處理那筆預約');
    await dialog.locator('select').selectOption('consultant_beta');
    await dialog.getByRole('button', { name: '停用' }).click();
    await expect(page.locator('#status')).toContainText('成功 1 位');
    expect(
      server.posted
        .filter((item) => item.path.endsWith('/owner'))
        .map((item) => item.body.target.id)
    ).toEqual(['appointment_a']);
  });

  // #864 schedule-people-4、r1-web-10
  for (const [name, seed, asked, done] of [
    [
      '讀不到',
      { contactsFail: 'network' },
      '現在讀不到他手上要追的客人，停用後請到回診頁「要聯絡的客人」檢查。',
      '現在讀不到他手上要追的客人'
    ],
    [
      '太長沒列完',
      { truncated: true },
      '還有沒列出來的，停用後請到回診頁「要聯絡的客人」檢查。',
      '還有沒列出來的，請到回診頁'
    ]
  ] as const)
    test(`停用諮詢師時聯絡清單${name}：照樣能停用，但說出來`, async ({
      page
    }) => {
      const server = await serve(page, { ...seed });
      await login(page, 'admin', {
        fresh: true,
        path: '/staff?internalTestBooking=1'
      });
      await showPanel(page, 'accounts-section');
      await page.locator('[data-consultant-toggle="consultant_alpha"]').click();
      const dialog = page.locator('.confirm-dialog');
      await expect(dialog).toContainText(asked);
      await dialog.getByRole('button', { name: '停用' }).click();
      await expect(page.locator('#status')).toContainText('已停用合成諮詢師甲');
      await expect(page.locator('#status')).toContainText(done);
      expect(server.roster[0]!.active).toBe(false);
    });

  test('客人先轉走了但停用沒成功：說清楚已經轉了幾位', async ({ page }) => {
    await serve(page, {
      contacts: [
        contact('appointment_a', {
          consultant: { consultantId: 'consultant_alpha' }
        })
      ],
      rosterFail: true
    });
    await login(page, 'admin', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await showPanel(page, 'accounts-section');
    await page.locator('[data-consultant-toggle="consultant_alpha"]').click();
    const dialog = page.locator('.confirm-dialog');
    await dialog.locator('select').selectOption('consultant_beta');
    await dialog.getByRole('button', { name: '停用' }).click();
    await expect(page.locator('#status')).toContainText(
      '已經先轉給合成諮詢師乙 1 位，但還沒停用成功，請再按一次停用。'
    );
  });

  // #864 web-booking-modules-14
  test('建立預約選好的諮詢師被停用：欄位寫明，改選後那句話收掉', async ({
    page
  }) => {
    const server = await serve(page);
    await login(page, 'front', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await showPanel(page, 'booking-section');
    const field = page.locator('#booking-consultant');
    await field.selectOption('consultant_alpha');
    server.roster[0]!.active = false;
    await page.locator('#sync-refresh').click();
    const gone = page.locator('#booking-consultant-error');
    await expect(gone).toHaveText('剛選的諮詢師已停用，請重新選，或留空。');
    await expect(field).toHaveValue('');
    // 名單全部停用也不能連欄位帶說明一起不見。
    server.roster[1]!.active = false;
    await page.locator('#sync-refresh').click();
    await expect(field.locator('option')).toHaveCount(1);
    await expect(gone).toHaveCount(1);
    server.roster[1]!.active = true;
    await page.locator('#sync-refresh').click();
    await field.selectOption('consultant_beta');
    await expect(gone).toHaveCount(0);
    await expect(field).toHaveValue('consultant_beta');
  });

  test('empty, cut off, and unreadable say so in one line', async ({
    page
  }) => {
    await serve(page, {
      contacts: [contact('appointment_a')],
      truncated: true
    });
    await open(page);
    await expect(page.locator('#contact-list')).toContainText(
      '只列出前面的 1 位'
    );

    const other = await page.context().newPage();
    await serve(other, { contactsFail: 'network' });
    await open(other);
    await expect(other.locator('#contact-list')).toContainText(
      '要聯絡的客人暫時讀不到。'
    );
    await expect(
      other.getByRole('button', { name: '重試' }).first()
    ).toBeVisible();
  });

  test('a role the server refuses never sees the block; local mode has none and never asks', async ({
    page
  }) => {
    const refused = await serve(page, { contactsFail: 'denied' });
    await open(page);
    await expect(page.locator('#follow-up-list')).toBeVisible();
    await expect.poll(() => refused.reads.contacts).toBeGreaterThan(0);
    await expect(page.locator('#contact-section')).toBeHidden();

    const local = await page.context().newPage();
    let asked = 0;
    await local.route('**/v1/contacts', (route) => {
      asked += 1;
      return route.abort();
    });
    await login(local, 'front', { fresh: true, path: '/staff' });
    await showPanel(local, 'follow-up-section');
    await expect(local.locator('#follow-up-list')).toBeVisible();
    await expect(local.locator('#contact-section')).toBeHidden();
    expect(asked).toBe(0);
  });

  test('what is being typed survives the background refresh', async ({
    page
  }) => {
    await serve(page, { contacts: [contact('appointment_a')] });
    await open(page);
    const item = row(page, 'appointment_a');
    await item.getByRole('button', { name: '之後再打' }).click();
    const input = item.locator('input[type="date"]');
    const day = taipeiDay(4);
    await input.fill(day);
    // 同步按鈕與背景更新走同一條路；填到一半時整次更新都延後，不會重畫掉。
    await page.evaluate(() => {
      window.dispatchEvent(new Event('contacts:changed'));
      document.getElementById('sync-refresh')?.click();
    });
    await page.waitForTimeout(400);
    await expect(input).toHaveValue(day);
    await expect(input).toBeFocused();
  });

  // 收起來後看不到的欄位，不能讓整個工作臺一直當成「正在填」。
  test('「之後再打」選了日期沒送出就收起來：其他頁照樣更新；再打開日期還在，送的是那一位那一天', async ({
    page
  }) => {
    const server = await serve(page, {
      contacts: [
        contact('appointment_e', { nextCallOn: taipeiDay(10) }),
        contact('appointment_f', { nextCallOn: taipeiDay(11) })
      ]
    });
    await open(page);
    const fold = page.locator('[data-contact-later] > summary');
    await fold.click();
    const item = row(page, 'appointment_f');
    const input = item.locator('input[type="date"]');
    const day = taipeiDay(4);
    await item.getByRole('button', { name: '沒接' }).click();
    await input.fill(day);
    await fold.click();
    await expect(item).toBeHidden();

    // 另一臺多了一筆：今天頁按「重新整理資料」要看得到。
    server.rows.push(
      visit('appointment_new', {
        status: 'arrived',
        startsAt: `${taipeiDay()}T10:00:00.000+08:00`,
        endsAt: `${taipeiDay()}T10:30:00.000+08:00`,
        patient: { name: '合成客人新來', phone: '0912000333' }
      })
    );
    await showPanel(page, 'overview');
    await page.locator('#sync-refresh').click();
    await expect(page.locator('#today-list')).toContainText('合成客人新來');

    // 名單也換過一份（前面那一位同事剛改過）：再打開時，日期還在原本那一位。
    server.contacts[0].revision = 3;
    server.contacts[0].nextCallOn = taipeiDay(12);
    await showPanel(page, 'follow-up-section');
    const reread = page.waitForResponse('**/v1/contacts');
    await page.evaluate(() => {
      window.dispatchEvent(new Event('contacts:changed'));
      document.getElementById('sync-refresh')?.click();
    });
    await reread;
    await fold.click();
    await expect(page.locator('#contact-later input[type="date"]')).toHaveCount(
      1
    );
    await expect(input).toHaveValue(day);
    await item.getByRole('button', { name: '記下沒接' }).click();
    await expect(page.locator('#status')).toContainText('合成客人f：沒接');
    expect(server.posted).toEqual([
      {
        path: '/v1/contacts/outcome',
        body: expect.objectContaining({
          target: { kind: 'appointment', id: 'appointment_f' },
          outcome: 'no_answer',
          nextCallOn: day
        })
      }
    ]);
  });

  for (const width of [390, 1280])
    test(`漸層只有今天要打的那一筆有；每一列主要動作在最右邊，「不要再聯絡」最淡（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await serve(page, {
        contacts: MANY,
        rows: [
          visit('appointment_v', {
            followUp: { decision: 'required', dueAt: null, current: true }
          })
        ]
      });
      await open(page);
      const main = async (item: Locator, name: string, face: RegExp) => {
        const buttons = item.locator(
          ':is(.contact-acts, .contact-often) > button:visible'
        );
        const primary = buttons.last();
        await expect(primary).toHaveText(name);
        expect(await primary.evaluate(ownFace)).toMatch(face);
        // 主要的在最後一行的最右邊。
        const edge = await item.locator('.contact-acts').evaluate((acts) => {
          const boxes = [
            ...acts.querySelectorAll(
              ':is(.contact-acts, .contact-often) > button'
            )
          ].map((button) => button.getBoundingClientRect());
          const last = boxes.at(-1)!;
          return (
            Math.max(...boxes.map((one) => one.right)) - last.right < 1 &&
            Math.max(...boxes.map((one) => one.bottom)) - last.bottom < 1
          );
        });
        expect(edge, name).toBe(true);
      };
      await main(row(page, 'appointment_b'), '聯絡到了', /gradient/);
      await main(row(page, 'appointment_a'), '聯絡到了', /^none$/);
      await main(followRow(page, 'patient_c'), '約回診', /^none$/);
      await main(row(page, 'appointment_d'), '去處理這一筆', /^none$/);
      const pending = page.locator('[data-followup-pending-row]');
      await main(pending, '約回診', /^none$/);
      // 整頁只有今天要打的那一筆的那一顆有漸層；其他有框的按鈕底色都一樣（白）。
      const faces = await page
        .locator('#follow-up-section button:visible, summary.button:visible')
        .evaluateAll((all) =>
          all
            .filter((node) => !node.closest('#sync-line'))
            .map((node) => {
              const style = getComputedStyle(node);
              return {
                text: node.textContent?.trim(),
                tinted: !/(^|, )none$/.test(style.backgroundImage),
                due: node.closest('.is-today') !== null,
                fill: style.backgroundColor
              };
            })
        );
      expect(faces.filter(({ tinted }) => tinted)).toEqual([
        expect.objectContaining({ text: '聯絡到了', due: true })
      ]);
      const white = await page
        .locator('.followup-tel:visible')
        .first()
        .evaluate((node) => getComputedStyle(node).backgroundColor);
      for (const { text, tinted, fill } of faces)
        if (!tinted) expect([white, 'rgba(0, 0, 0, 0)'], text).toContain(fill);
      const weight = (button: Locator) =>
        button.evaluate((node) => {
          const style = getComputedStyle(node);
          return {
            filled: style.backgroundColor !== 'rgba(0, 0, 0, 0)',
            bold: Number(style.fontWeight) >= 500
          };
        });
      const quiet = { filled: false, bold: false };
      const item = row(page, 'appointment_a');
      if (width === 390) await item.locator('[data-contact-more]').click();
      expect(
        await weight(item.getByRole('button', { name: '不要再聯絡' }))
      ).toEqual(quiet);
      expect(
        await weight(pending.getByRole('button', { name: '不用回診' }))
      ).toEqual(quiet);
      expect(await weight(item.getByRole('button', { name: '沒接' }))).toEqual({
        filled: true,
        bold: true
      });
    });

  for (const width of [320, 375, 390])
    test(`「登錄回診」和名字同一行、靠右，不另外佔一行（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await serve(page, {
        rows: [
          visit('appointment_v'),
          visit('appointment_w', {
            patient: { name: '歐陽雅婷雅婷', phone: '0912000223' }
          })
        ]
      });
      await open(page);
      const rows = page.locator('[data-followup-row]');
      await expect(rows).toHaveCount(2);
      for (const item of await rows.all()) {
        const at = await item.evaluate((node) => {
          const of = (selector: string) =>
            node.querySelector(selector)!.getBoundingClientRect();
          const [name, record, why] = [
            of('.contact-who > b'),
            of('[data-followup-toggle]'),
            of('.contact-why')
          ];
          return {
            middle: (name.top + name.bottom) / 2,
            top: record.top,
            bottom: record.bottom,
            gap: record.left - name.right,
            edge: node.getBoundingClientRect().right - record.right,
            why: why.top
          };
        });
        expect(at.middle).toBeGreaterThan(at.top);
        expect(at.middle).toBeLessThan(at.bottom);
        expect(at.gap).toBeGreaterThanOrEqual(8);
        expect(at.edge).toBeLessThanOrEqual(1);
        // 按鈕底下沒有再多一行：說明接在名字那一塊的下面，也是最後一行。
        expect(at.why).toBeGreaterThanOrEqual(at.bottom - 1);
      }
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth - innerWidth
        )
      ).toBeLessThanOrEqual(0);
    });

  // 讀到一半的名單這時才回來，而且「之後再打」已經沒有人了。
  for (const how of ['填日期', '按著按鈕'] as const)
    test(`「之後再打」${how}時名單變空：那一塊先留著，放開才收`, async ({
      page
    }) => {
      const server = await serve(page, {
        contacts: [contact('appointment_e', { nextCallOn: taipeiDay(10) })]
      });
      await open(page);
      const later = page.locator('#contact-later');
      await later.locator('summary').click();
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      await page.route('**/v1/contacts', async (route) => {
        await held;
        await route.fallback();
      });
      const reading = page.waitForRequest('**/v1/contacts');
      await page.evaluate(() => {
        window.dispatchEvent(new Event('contacts:changed'));
        document.getElementById('sync-refresh')?.click();
      });
      await reading;
      const item = row(page, 'appointment_e');
      const button = item.getByRole('button', { name: '沒接' });
      const input = item.locator('input[type="date"]');
      if (how === '填日期') {
        await button.click();
        await input.fill(taipeiDay(4));
      } else {
        await button.hover();
        await page.mouse.down();
      }
      server.contacts.length = 0;
      const answered = page.waitForResponse('**/v1/contacts');
      release();
      await answered;
      await page.waitForTimeout(400);
      await expect(later).toBeVisible();
      if (how === '填日期') {
        await expect(input).toBeFocused();
        await expect(input).toHaveValue(taipeiDay(4));
        await input.blur();
      } else {
        await expect(button).toBeVisible();
        await page.mouse.move(0, 0);
        await page.mouse.up();
      }
      await expect(later).toBeHidden();
      await expect(item).toHaveCount(0);
      // 再讀一次，內容一樣：照樣是收起來的。
      const again = page.waitForResponse('**/v1/contacts');
      await page.evaluate(() => {
        window.dispatchEvent(new Event('contacts:changed'));
        document.getElementById('sync-refresh')?.click();
      });
      await again;
      await page.waitForTimeout(200);
      await expect(later).toBeHidden();
    });

  test('只有「之後再打」的客人：上面不列要打的，下面那一句不說名單裡有人', async ({
    page
  }) => {
    await serve(page, {
      contacts: [
        contact('appointment_v', {
          target: { kind: 'follow_up', id: 'patient_appointment_v' },
          reason: 'follow_up_unbooked',
          status: 'completed',
          nextCallOn: taipeiDay(3)
        })
      ],
      rows: [
        visit('appointment_v', {
          followUp: { decision: 'required', dueAt: null, current: true }
        }),
        visit('appointment_w')
      ]
    });
    await open(page);
    // 0 件的不列；之後再打今天不用處理，也不列。
    await expect(page.locator('#follow-up-summary')).toHaveText('沒登錄 1');
    await expect(page.locator('[data-also-listed]')).toHaveText(
      '還有 1 位也沒約回診，在「之後再打」裡。'
    );
  });

  test('也沒約回診的客人兩段都有：寫清楚各幾位', async ({ page }) => {
    const call = (id: string, more = {}) =>
      contact(id, {
        target: { kind: 'follow_up', id: `patient_${id}` },
        reason: 'follow_up_unbooked',
        status: 'completed',
        ...more
      });
    const waiting = (id: string) =>
      visit(id, {
        followUp: { decision: 'required', dueAt: null, current: true }
      });
    await serve(page, {
      contacts: [
        call('appointment_v'),
        call('appointment_w'),
        call('appointment_x', { nextCallOn: taipeiDay(3) })
      ],
      rows: ['appointment_v', 'appointment_w', 'appointment_x'].map(waiting)
    });
    await open(page);
    await expect(page.locator('[data-also-listed]')).toHaveText(
      '還有 3 位也沒約回診：2 位在「要聯絡的客人」，1 位在「之後再打」。'
    );
  });

  test('電腦上把字放大到 200%：姓名在同一行，按鈕排在資料下面', async ({
    page
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await serve(page, {
      contacts: [contact('appointment_a')],
      rows: [visit('appointment_w')]
    });
    await open(page);
    const rows = page.locator('#follow-up-section .contact-row');
    await expect(rows).toHaveCount(2);
    const lines = () =>
      rows.evaluateAll((all) =>
        all.map((row) => {
          const name = row.querySelector('b')!;
          const acts = row.querySelector('.contact-acts');
          const range = document.createRange();
          range.selectNodeContents(name);
          return {
            lines: new Set(
              [...range.getClientRects()].map(({ top }) => Math.round(top))
            ).size,
            beside:
              acts !== null &&
              acts.getBoundingClientRect().left >=
                name.parentElement!.getBoundingClientRect().right
          };
        })
      );
    // 一般字級照舊：按鈕在右邊。
    expect((await lines())[0]).toEqual({ lines: 1, beside: true });
    await doubleText(page);
    await expect
      .poll(lines)
      .toEqual(Array(2).fill({ lines: 1, beside: false }));
  });

  // 電腦上字放大兩倍時按鈕排到下拉下面，原本只隔 4px，容易按錯。
  test('文字 200%：「誰在追」下拉和下面的按鈕至少隔 8px', async ({ page }) => {
    await serve(page, { contacts: [contact('appointment_a')] });
    await open(page);
    await doubleText(page);
    const one = row(page, 'appointment_a');
    for (const width of [375, 768, 1024, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      // 手機的下拉在「更多」裡，下面是「不要再聯絡」。
      const phone = width <= 768;
      if (phone) {
        const more = one.locator('[data-contact-more]');
        if ((await more.getAttribute('aria-expanded')) === 'false')
          await more.click();
      }
      const gap = async () => {
        const select = await one
          .locator('select[data-contact-owner]')
          .boundingBox();
        const below = await one
          .locator(
            phone ? '[data-contact-outcome="do_not_contact"]' : '.contact-acts'
          )
          .boundingBox();
        // 換寬度的那一刻整列會重畫，可能剛好量不到：等下一次再量。
        return select && below ? below.y - (select.y + select.height) : -1;
      };
      await expect.poll(gap, `${width}`).toBeGreaterThanOrEqual(8);
    }
  });

  // #864 web-booking-modules-5
  test('用滑鼠按「沒接」焦點在日期欄；前一位還在送出，另一位的表單照樣馬上打開', async ({
    page
  }) => {
    const server = await serve(page, {
      contacts: [contact('appointment_a'), contact('appointment_b')]
    });
    await open(page);
    const first = row(page, 'appointment_a');
    await first.getByRole('button', { name: '沒接' }).click();
    await expect(first.locator('input[type="date"]')).toBeFocused();

    let answer!: () => void;
    const held = new Promise<void>((resolve) => (answer = resolve));
    await page.route('**/v1/contacts/outcome', async (route) => {
      await held;
      await route.fallback();
    });
    await first.getByRole('button', { name: '記下沒接' }).click();
    await expect(page.locator('#status')).toContainText('正在記下');
    const second = row(page, 'appointment_b');
    await second.getByRole('button', { name: '之後再打' }).click();
    await expect(second.locator('input[type="date"]')).toBeFocused();
    // 送到一半的那一位不能再送一次。
    await expect(first.locator('[data-contact-send]')).toBeDisabled();
    await first.getByRole('button', { name: '聯絡到了' }).click();
    const date = second.locator('input[type="date"]');
    const day = taipeiDay(4);
    await date.fill(day);
    answer();
    await expect(page.locator('#status')).toContainText('沒接');
    // 前一位存好就換成新結果；正在填的這一位，焦點與日期都不動。
    await expect(first.locator('[data-contact-form]')).toHaveCount(0);
    await expect(first).toContainText('上次：沒接');
    await expect(date).toBeFocused();
    await expect(date).toHaveValue(day);
    expect(server.posted).toHaveLength(1);

    await second.getByRole('button', { name: '先不要' }).press('Enter');
    await expect(
      second.getByRole('button', { name: '之後再打' })
    ).toBeFocused();
  });

  test('兩位都在送出，先存好的那一位馬上換成新結果，不能再送一次', async ({
    page
  }) => {
    const server = await serve(page, {
      contacts: [contact('appointment_a'), contact('appointment_b')]
    });
    await open(page);
    const answers = new Map<string, () => void>();
    await page.route('**/v1/contacts/outcome', async (route) => {
      const { target } = route.request().postDataJSON() as {
        target: { id: string };
      };
      await new Promise<void>((resolve) => answers.set(target.id, resolve));
      await route.fallback();
    });
    const ids = ['appointment_a', 'appointment_b'];
    for (const id of ids) {
      await row(page, id).getByRole('button', { name: '沒接' }).click();
      await row(page, id).getByRole('button', { name: '記下沒接' }).click();
      await expect.poll(() => answers.has(id)).toBe(true);
    }
    const [first, second] = ids.map((id) => row(page, id)) as [
      ReturnType<typeof row>,
      ReturnType<typeof row>
    ];
    answers.get('appointment_a')!();
    await expect(first).toContainText('上次：沒接');
    await expect(first.locator('[data-contact-form]')).toHaveCount(0);
    await expect(second.locator('[data-contact-send]')).toBeDisabled();
    answers.get('appointment_b')!();
    await expect(second).toContainText('上次：沒接');
    await expect(second.locator('[data-contact-form]')).toHaveCount(0);
    expect(server.posted).toHaveLength(2);
  });

  test('同事剛改過、或第一次沒送成按重試：正在填下一位時，前一位照樣換成最新的', async ({
    page
  }) => {
    const server = await serve(page, {
      contacts: [contact('appointment_a'), contact('appointment_b')],
      staleOnce: ['appointment_a']
    });
    await open(page);
    const first = row(page, 'appointment_a');
    const second = row(page, 'appointment_b');
    const date = second.locator('input[type="date"]');
    const waiting: (() => void)[] = [];
    let down = false;
    await page.route('**/v1/contacts/outcome', async (route) => {
      if (down) {
        down = false;
        return route.fulfill({
          status: 503,
          json: { error: { code: 'SERVICE_UNAVAILABLE' } }
        });
      }
      await new Promise<void>((resolve) => waiting.push(resolve));
      return route.fallback();
    });
    await first.getByRole('button', { name: '沒接' }).click();
    await first.getByRole('button', { name: '記下沒接' }).click();
    await expect.poll(() => waiting.length).toBe(1);
    await second.getByRole('button', { name: '之後再打' }).click();
    Object.assign(server.contacts[0]!, {
      lastOutcome: 'call_later',
      lastOutcomeAt: hours(0)
    });
    waiting[0]!();
    await expect(page.locator('#status')).toContainText('剛被別人更新了');
    await expect(first).toContainText('上次：之後再打');

    // 再送一次遇到忙線，按「重試」之後又回去填下一位。
    down = true;
    await first.getByRole('button', { name: '記下沒接' }).click();
    await page.locator('#status .inline-retry').click();
    await expect.poll(() => waiting.length).toBe(2);
    await date.focus();
    waiting[1]!();
    await expect(first).toContainText('上次：沒接');
    await expect(first.locator('[data-contact-form]')).toHaveCount(0);
    await expect(date).toBeFocused();
    expect(server.posted).toHaveLength(2);
  });

  test('按著下一位的按鈕時前一位剛好存好：按鈕不移走，放開照樣有反應', async ({
    page
  }) => {
    await serve(page, {
      contacts: [contact('appointment_a'), contact('appointment_b')]
    });
    await open(page);
    const first = row(page, 'appointment_a');
    const second = row(page, 'appointment_b');
    let answer!: () => void;
    const held = new Promise<void>((resolve) => (answer = resolve));
    await page.route('**/v1/contacts/outcome', async (route) => {
      await held;
      await route.fallback();
    });
    await first.getByRole('button', { name: '沒接' }).click();
    await first.getByRole('button', { name: '記下沒接' }).click();
    const button = second.getByRole('button', { name: '沒接' });
    await button.hover();
    const before = await button.boundingBox();
    await page.mouse.down();
    const saved = page.waitForResponse('**/v1/contacts/outcome');
    answer();
    await saved;
    // 結果那句也等放開才寫：它可能比「正在記下」多一行，會把按鈕往下推。
    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve))
        )
    );
    expect(await button.boundingBox()).toEqual(before);
    await page.mouse.up();
    await expect(page.locator('#status')).toContainText('合成客人a：沒接');
    await expect(second.locator('input[type="date"]')).toBeVisible();
    await expect(first.locator('[data-contact-form]')).toHaveCount(0);
  });

  test('手指按著下一位的按鈕時前一位剛好存好：等到 click 才換那一列', async ({
    page
  }) => {
    await serve(page, {
      contacts: [contact('appointment_a'), contact('appointment_b')]
    });
    await open(page);
    const first = row(page, 'appointment_a');
    let answer!: () => void;
    const held = new Promise<void>((resolve) => (answer = resolve));
    await page.route('**/v1/contacts/outcome', async (route) => {
      await held;
      await route.fallback();
    });
    await first.getByRole('button', { name: '沒接' }).click();
    await first.getByRole('button', { name: '記下沒接' }).click();
    // 表單打開後還有一顆「記下沒接」，所以要整個字都一樣。
    const button = row(page, 'appointment_b').getByRole('button', {
      name: '沒接',
      exact: true
    });
    const touch = (type: string) =>
      button.dispatchEvent(type, { bubbles: true, pointerType: 'touch' });
    await touch('pointerdown');
    const saved = page.waitForResponse('**/v1/contacts/outcome');
    answer();
    await saved;
    // 觸控的 click 比放開晚一個工作才到：這段時間清單不能先重排。
    const stayed = await button.evaluate(async (node) => {
      node.dispatchEvent(
        new PointerEvent('pointerup', { bubbles: true, pointerType: 'touch' })
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      const waiting =
        document.querySelector('[data-contact-form="no_answer"]') !== null;
      (node as HTMLButtonElement).click();
      return waiting;
    });
    expect(stayed).toBe(true);
    await expect(page.locator('#status')).toContainText('合成客人a：沒接');
    await expect(
      row(page, 'appointment_b').locator('input[type="date"]')
    ).toBeVisible();
    await expect(first.locator('[data-contact-form]')).toHaveCount(0);

    // 放開後沒有 click（手指滑開了）：不會一直等，那一列照樣換成最新的。
    const second = row(page, 'appointment_b');
    let answerSecond!: () => void;
    const heldSecond = new Promise<void>((resolve) => (answerSecond = resolve));
    await page.route('**/v1/contacts/outcome', async (route) => {
      await heldSecond;
      await route.fallback();
    });
    await second.getByRole('button', { name: '記下沒接' }).click();
    const other = first.getByRole('button', { name: '聯絡到了' });
    await other.dispatchEvent('pointerdown', {
      bubbles: true,
      pointerType: 'touch'
    });
    const savedSecond = page.waitForResponse('**/v1/contacts/outcome');
    answerSecond();
    await savedSecond;
    await expect(second).not.toContainText('上次：沒接');
    await other.dispatchEvent('pointerup', {
      bubbles: true,
      pointerType: 'touch'
    });
    await expect(page.locator('#status')).toContainText('合成客人b：沒接');
    await expect(second).toContainText('上次：沒接');
  });

  test('改了誰在追、接著填另一位：再改回原本的人也會存', async ({ page }) => {
    const server = await serve(page, {
      contacts: [contact('appointment_a'), contact('appointment_b')]
    });
    await open(page);
    const select = row(page, 'appointment_a').locator(
      'select[data-contact-owner]'
    );
    const date = row(page, 'appointment_b').locator('input[type="date"]');
    let answer!: () => void;
    const held = new Promise<void>((resolve) => (answer = resolve));
    await page.route(
      '**/v1/contacts/owner',
      async (route) => {
        await held;
        await route.fallback();
      },
      { times: 1 }
    );
    await select.selectOption('consultant_beta');
    await row(page, 'appointment_b')
      .getByRole('button', { name: '沒接' })
      .click();
    await expect(date).toBeFocused();
    answer();
    await expect(page.locator('#status')).toContainText('由合成諮詢師乙追');
    await expect(date).toBeFocused();
    await expect(select).toBeEnabled();
    await select.selectOption('');
    await expect(page.locator('#status')).toContainText('沒人在追');
    expect(server.posted.map(({ body }) => body.consultantId)).toEqual([
      'consultant_beta',
      null
    ]);
  });

  test('改誰在追時斷線：選單退回原本的人，「重試」送的還是剛才選的那一位', async ({
    page
  }) => {
    const server = await serve(page, { contacts: [contact('appointment_a')] });
    await open(page);
    const select = row(page, 'appointment_a').locator(
      'select[data-contact-owner]'
    );
    await page.route(
      '**/v1/contacts/owner',
      (route) =>
        route.fulfill({
          status: 503,
          json: { error: { code: 'SERVICE_UNAVAILABLE' } }
        }),
      { times: 1 }
    );
    await select.selectOption('consultant_beta');
    await expect(page.locator('#status')).toContainText('沒有記下');
    await expect(select).toHaveValue('');
    await page.locator('#status .inline-retry').click();
    await expect(page.locator('#status')).toContainText('由合成諮詢師乙追');
    await expect(select).toHaveValue('consultant_beta');
    expect(server.posted.map(({ body }) => body.consultantId)).toEqual([
      'consultant_beta'
    ]);
  });

  test('表單開著時過了預約時間：按「先不要」收起來，焦點到「去處理這一筆」', async ({
    page
  }) => {
    const server = await serve(page, { contacts: [contact('appointment_a')] });
    await open(page);
    const item = row(page, 'appointment_a');
    await item.getByRole('button', { name: '沒接' }).click();
    server.contacts[0]!.reason = 'overdue';
    await item.locator('input[type="date"]').blur();
    await page.evaluate(() =>
      window.dispatchEvent(new Event('contacts:changed'))
    );
    await showPanel(page, 'overview');
    await showPanel(page, 'follow-up-section');
    const go = item.locator('[data-contact-go]');
    await expect(go).toBeVisible();
    await item.getByRole('button', { name: '先不要' }).click();
    await expect(item.locator('[data-contact-form]')).toHaveCount(0);
    await expect(go).toBeFocused();
  });

  test('選到一半的下次日期：再按另一位也留著，按下去的當下不會換掉按鈕', async ({
    page
  }) => {
    const server = await serve(page, {
      contacts: [contact('appointment_a'), contact('appointment_b')]
    });
    await open(page);
    const item = row(page, 'appointment_a');
    await item.getByRole('button', { name: '沒接' }).click();
    const day = taipeiDay(4);
    await item.locator('input[type="date"]').fill(day);
    await row(page, 'appointment_b')
      .getByRole('button', { name: '之後再打' })
      .click();
    await expect(item.locator('input[type="date"]')).toHaveValue(day);

    // 讀清單的回應晚到，那時焦點在日期欄；按下按鈕讓焦點離開，也不能在放開之前重畫。
    let answer!: () => void;
    const held = new Promise<void>((resolve) => (answer = resolve));
    await page.route(
      '**/v1/contacts',
      async (route) => {
        await held;
        await route.fallback();
      },
      { times: 1 }
    );
    server.contacts.push(contact('appointment_c'));
    const asked = page.waitForRequest('**/v1/contacts');
    const read = page.waitForResponse('**/v1/contacts');
    await page.evaluate(() =>
      window.dispatchEvent(new Event('contacts:changed'))
    );
    await showPanel(page, 'overview');
    await showPanel(page, 'follow-up-section');
    await asked;
    await item.locator('input[type="date"]').focus();
    answer();
    await read;
    await page.waitForTimeout(200);
    const send = item.getByRole('button', { name: '記下沒接' });
    await send.hover();
    await page.mouse.down();
    await page.waitForTimeout(150);
    await page.mouse.up();
    await expect(page.locator('#status')).toContainText('沒接');
    expect(server.posted).toHaveLength(1);
    expect(server.posted[0].body).toMatchObject({
      outcome: 'no_answer',
      nextCallOn: day
    });
    await expect(row(page, 'appointment_c')).toBeVisible();
  });
});

// 樣式登入後才載入，一載好就畫清單、量位置。原本就在頁面上的每一個元素要當場換好：減少動態
// 時以前晚一兩格，量到的位置差 28 到 32px；字級會傳給裡面的，Safari 上一層換完才換下一層。
for (const [name, motion] of [
  ['減少動態', 'reduce'],
  ['一般動態', 'no-preference']
] as const)
  test(`回診頁第一次打開（${name}）：清單畫出來的當下，頁面上的元素都已經是新樣子`, async ({
    page
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ reducedMotion: motion });
    await page.addInitScript(() => {
      let nodes: Element[] = [];
      const looks = () =>
        nodes.map((node) => {
          const style = getComputedStyle(node);
          return `${node.localName}#${node.id} ${[
            style.display,
            style.fontSize,
            style.lineHeight,
            style.margin,
            style.padding
          ].join(' ')}`;
        });
      const drawn = new Promise((resolve) =>
        new MutationObserver((_, watch) => {
          if (document.querySelector('[data-contact-row]') === null) return;
          watch.disconnect();
          nodes = [...document.querySelectorAll('#follow-up-section *')];
          resolve(looks());
        }).observe(document, { childList: true, subtree: true })
      );
      Object.assign(window, { drawn, looks });
    });
    await serve(page, { contacts: [contact('appointment_a')] });
    await open(page);
    const drawn = await page.evaluate('drawn');
    await page.waitForTimeout(500);
    expect(drawn).toEqual(await page.evaluate('looks()'));
  });

// FOLLOWUP-PHONE-MORE-2026-12-26：手機上每一位外面只留常用的，其餘收進「更多」。
test.describe('回診頁手機版：少用的按鈕收進「更多」', () => {
  const PEOPLE = () => [
    contact('appointment_a', {
      reason: 'rescheduled',
      consultant: { consultantId: 'consultant_alpha' }
    }),
    {
      ...contact('patient_c', { reason: 'follow_up_unbooked' }),
      target: { kind: 'follow_up', id: 'patient_c' }
    },
    contact('appointment_g')
  ];
  const phone = async (page: Page, width = 390, height = 844) => {
    await page.setViewportSize({ width, height });
  };
  const summary = (item: Locator) => item.locator('[data-contact-more]');
  const rare = (item: Locator) => item.locator('[data-contact-rare]');
  /** 每兩分鐘一次的背景更新（不能用按鈕：按了別的地方，「更多」本來就會收）。 */
  const reread = (page: Page) => page.clock.fastForward(121_000);

  test('外面只有常用的和「誰在追」的文字；打開後外面的按鈕留在原位', async ({
    page
  }) => {
    await phone(page);
    await serve(page, { contacts: PEOPLE() });
    await open(page);
    const item = row(page, 'appointment_a');
    const book = followRow(page, 'patient_c');
    const buttons = (scope: Locator) =>
      scope.locator('.contact-acts button:visible');
    await expect(buttons(item)).toHaveText(['更多', '沒接', '聯絡到了']);
    await expect(buttons(book)).toHaveText([
      '更多',
      '沒接',
      '聯絡到了',
      '約回診'
    ]);
    await expect(item.locator('.contact-meta')).toContainText(
      '誰在追：合成諮詢師甲'
    );
    await expect(book.locator('.contact-meta')).toContainText(
      '誰在追：還沒指派'
    );
    await expect(
      item.getByLabel('更多，合成客人a', { exact: true })
    ).toBeVisible();

    const boxes = () =>
      item
        .locator('.contact-acts :is(.contact-often > button, .contact-more)')
        .evaluateAll((nodes) =>
          nodes.map((node) => {
            const { left, top, right, height } = node.getBoundingClientRect();
            return [left, top + window.scrollY, right, height].map(Math.round);
          })
        );
    const before = await boxes();
    const [fold, missed, reached] = before as [number[], number[], number[]];
    // 同一排，由左到右：更多、沒接、聯絡到了；每一顆都夠大。
    expect(new Set(before.map(([, top]) => top)).size).toBe(1);
    expect(fold[2]!).toBeLessThan(missed[0]!);
    expect(missed[2]!).toBeLessThan(reached[0]!);
    for (const [, , , height] of before)
      expect(height).toBeGreaterThanOrEqual(44);

    await summary(item).click();
    await expect(rare(item)).toBeVisible();
    expect(await boxes()).toEqual(before);
    await expect(buttons(item)).toHaveText([
      '更多',
      '沒接',
      '聯絡到了',
      '不要再聯絡',
      '之後再打'
    ]);
    await expect(item.locator('select[data-contact-owner]')).toBeVisible();
    // 一次開一顆。
    await summary(book).click();
    await expect(rare(book)).toBeVisible();
    await expect(rare(item)).toBeHidden();
  });

  test('鍵盤：Enter 打開、Escape 收起，焦點回到「更多」；換到一半的人不會存', async ({
    page
  }) => {
    await phone(page);
    const server = await serve(page, { contacts: PEOPLE() });
    await open(page);
    const item = row(page, 'appointment_a');
    const select = item.locator('select[data-contact-owner]');
    await summary(item).focus();
    await page.keyboard.press('Enter');
    await expect(rare(item)).toBeVisible();
    await select.focus();
    await page.keyboard.press('ArrowDown');
    // 有的瀏覽器方向鍵會先打開選單；兩種都算換到一半。
    await select.evaluate((node: HTMLSelectElement) => {
      node.value = 'consultant_beta';
    });
    await select.dispatchEvent('change', { bubbles: true });
    await expect(select.locator('+ *')).toHaveText('按 Enter 儲存');
    await select.dispatchEvent('keydown', { key: 'Escape', bubbles: true });
    await expect(rare(item)).toBeHidden();
    await expect(summary(item)).toBeFocused();
    await expect(select).toHaveValue('consultant_alpha');
    expect(server.posted).toHaveLength(0);
    // 重新打開是乾淨的：沒有剩下的說明，直接選就存。
    await page.keyboard.press('Enter');
    await expect(rare(item)).toBeVisible();
    await expect(select.locator('+ *')).toHaveText('');
    await select.selectOption('consultant_beta');
    await expect(page.locator('#status')).toContainText('由合成諮詢師乙追');
  });

  // 已經往下捲時瀏覽器也可能自己捲回來：不關掉它，按鈕照樣只補一次、停在原位。
  test('已往下捲時點外面收起：下面那一列的按鈕不會從手指底下跑掉，而且按得到', async ({
    page
  }) => {
    await phone(page);
    await serve(page, { contacts: PEOPLE() });
    await open(page);
    const item = row(page, 'appointment_a');
    await summary(item).click();
    await expect(rare(item)).toBeVisible();
    await waitForScrollIdle(page);
    const next = row(page, 'appointment_g').getByRole('button', {
      name: '沒接',
      exact: true
    });
    // 停在還沒捲到底的地方：捲到底時頁面一變短，瀏覽器自己就把位置補回來，量不出差別。
    await next.evaluate((node) => {
      const dock = document.querySelector('#workspace-navigation')!;
      window.scrollBy({
        top:
          node.getBoundingClientRect().bottom +
          16 -
          dock.getBoundingClientRect().top,
        behavior: 'instant'
      });
    });
    await waitForScrollIdle(page);
    const top = (await next.boundingBox())!.y;
    // 量「更多」收起、按鈕收到點擊的那一刻：之後日期欄打開並拿到焦點，瀏覽器會為了露出
    // 日期欄再捲，捲多少看瀏覽器，不算這一項。
    await next.evaluate((node) =>
      node.addEventListener(
        'click',
        () => {
          document.body.dataset.pressedTop = String(
            node.getBoundingClientRect().top
          );
          document.body.dataset.moreOpen = String(
            document.querySelectorAll(
              '[data-contact-more][aria-expanded="true"]'
            ).length
          );
        },
        { once: true }
      )
    );
    await next.click();
    await expect(rare(item)).toBeHidden();
    const input = row(page, 'appointment_g').locator('input[type="date"]');
    await expect(input).toBeFocused();
    const pressed = await page.evaluate(() => ({ ...document.body.dataset }));
    expect(pressed['moreOpen']).toBe('0');
    expect(Math.abs(Number(pressed['pressedTop']) - top)).toBeLessThan(2);

    await summary(item).click();
    await expect(rare(item)).toBeVisible();
    await page.locator('#follow-up-heading').click();
    await expect(rare(item)).toBeHidden();
  });

  test('在頁首時點外面收起：上面沒有地方可以捲，頁面留在頁首，那一顆照樣按得到', async ({
    page
  }) => {
    await phone(page, 390, 1600);
    const server = await serve(page, { contacts: PEOPLE() });
    await open(page);
    const item = row(page, 'appointment_a');
    await summary(item).click();
    await expect(rare(item)).toBeVisible();
    await waitForScrollIdle(page);
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    await row(page, 'appointment_g')
      .getByRole('button', { name: '聯絡到了' })
      .click();
    await expect(rare(item)).toBeHidden();
    await expect
      .poll(() => server.posted.map(({ body }) => body.target))
      .toEqual([expect.objectContaining({ id: 'appointment_g' })]);
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
  });

  test('改誰在追存好的那一刻正按著別人的按鈕：照樣送出那一位，畫面也不跳', async ({
    page
  }) => {
    await phone(page);
    const server = await serve(page, { contacts: PEOPLE(), writeDelay: 700 });
    await open(page);
    const item = row(page, 'appointment_a');
    const reached = row(page, 'appointment_g').getByRole('button', {
      name: '聯絡到了'
    });
    const change = async (value: string) => {
      const saved = page.waitForResponse('**/v1/contacts/owner');
      await item.locator('select[data-contact-owner]').selectOption(value);
      return { saved };
    };
    const owner = item.locator('.contact-meta');
    await summary(item).click();
    await expect(rare(item)).toBeVisible();
    await waitForScrollIdle(page);

    // 沒碰畫面：存好前後，下面那一位的按鈕在同一個地方。
    await change('consultant_beta');
    // 上面那條「正在記下…」出來之後才量：它本來就占一條的高度。
    await expect(page.locator('#status')).toContainText('正在記下');
    const top = (await reached.boundingBox())!.y;
    await expect(owner).toContainText('合成諮詢師乙');
    await expect(page.locator('#status')).toContainText('由合成諮詢師乙追');
    expect(Math.abs((await reached.boundingBox())!.y - top)).toBeLessThan(2);

    const { saved } = await change('consultant_alpha');
    await reached.hover();
    await page.mouse.down();
    await saved;
    await page.waitForTimeout(100);
    // 還沒放開：這一列先不換。
    await expect(owner).toContainText('合成諮詢師乙');
    await page.mouse.up();
    await expect(owner).toContainText('合成諮詢師甲');
    await expect
      .poll(() => server.posted.at(-1))
      .toMatchObject({
        path: '/v1/contacts/outcome',
        body: { outcome: 'reached', target: { id: 'appointment_g' } }
      });
  });

  for (const [width, text] of [
    [320, 100],
    [320, 130],
    [390, 100],
    [390, 130],
    [390, 160],
    [390, 200]
  ] as const)
    test(`標記順序和畫面一樣，按鈕不互相蓋住（${width}px、文字 ${text}%）`, async ({
      page
    }) => {
      await phone(page, width);
      await serve(page, { contacts: PEOPLE() });
      await open(page);
      if (text !== 100) await doubleText(page, text);
      for (const item of [
        row(page, 'appointment_a'),
        followRow(page, 'patient_c')
      ]) {
        await expect(summary(item)).toBeVisible();
        const boxes = await item
          .locator('.contact-acts button:visible')
          .evaluateAll((nodes) =>
            nodes.map((node) => {
              const { left, right, top, bottom } = node.getBoundingClientRect();
              return {
                name: node.textContent.trim(),
                left,
                right,
                top,
                bottom
              };
            })
          );
        expect(boxes[0]!.name).toBe('更多');
        for (const [at, next] of boxes.slice(1).entries()) {
          const last = boxes[at]!;
          // 同一排往右，或在下面一排。
          const after =
            next.top >= last.bottom - 1 ||
            (Math.abs(next.top - last.top) < 2 && next.left >= last.right);
          expect(after, `${last.name} → ${next.name}`).toBe(true);
        }
      }
    });

  for (const width of [320, 390])
    test(`看完還沒登錄：「登錄回診」不蓋到電話，字放大也一樣（${width}px）`, async ({
      page
    }) => {
      await phone(page, width);
      await serve(page, { rows: [visit('appointment_done')] });
      await open(page);
      const item = page.locator('[data-followup-row="appointment_done"]');
      const act = item.getByRole('button', { name: '登錄回診' });
      const tel = item.locator('a[href^="tel:"]');
      await expect(act).toBeVisible();
      for (const text of [100, 130, 150, 160, 200]) {
        if (text !== 100) await doubleText(page, text);
        const [a, b, line] = await Promise.all(
          [act, tel, item].map(async (node) => (await node.boundingBox())!)
        );
        const apart =
          a!.x >= b!.x + b!.width ||
          a!.y >= b!.y + b!.height ||
          b!.y >= a!.y + a!.height;
        expect(apart, `文字 ${text}%`).toBe(true);
        expect(a!.x + a!.width).toBeLessThanOrEqual(line!.x + line!.width + 1);
        expect(b!.x + b!.width).toBeLessThanOrEqual(line!.x + line!.width + 1);
      }
    });

  test('記好「不要再聯絡」的那一位之後又列出來：「更多」是收著的', async ({
    page
  }) => {
    await phone(page);
    await serve(page, { contacts: PEOPLE() });
    await open(page);
    const item = row(page, 'appointment_a');
    await summary(item).click();
    await item.getByRole('button', { name: '不要再聯絡' }).click();
    // 這一件結束了，之後診所又改期，同一位再列出來。
    await page
      .locator('.confirm-dialog')
      .getByRole('button', { name: '不要再聯絡' })
      .click();
    await expect(page.locator('#status')).toContainText('不要再聯絡');
    await expect(item).toBeVisible();
    await expect(rare(item)).toBeHidden();
  });

  test('改誰在追：存好後外面的文字換掉、「更多」照樣開著；沒存成也開著', async ({
    page
  }) => {
    await phone(page);
    const server = await serve(page, {
      contacts: PEOPLE(),
      ownerFail: ['patient_c']
    });
    await open(page);
    const item = row(page, 'appointment_a');
    await summary(item).click();
    await item
      .locator('select[data-contact-owner]')
      .selectOption('consultant_beta');
    await expect(page.locator('#status')).toContainText('由合成諮詢師乙追');
    await expect(item.locator('.contact-meta')).toContainText(
      '誰在追：合成諮詢師乙'
    );
    await expect(rare(item)).toBeVisible();
    // 選單存的時候停用，焦點不能掉到頁首。
    await expect(summary(item)).toBeFocused();
    expect(server.posted).toEqual([
      {
        path: '/v1/contacts/owner',
        body: expect.objectContaining({
          consultantId: 'consultant_beta',
          expectedRevision: 0
        })
      }
    ]);

    const other = followRow(page, 'patient_c');
    await summary(other).click();
    const select = other.locator('select[data-contact-owner]');
    await select.selectOption('consultant_alpha');
    await expect(page.locator('#status')).toContainText('沒有記下');
    await expect(rare(other)).toBeVisible();
    await expect(select).toHaveValue('');
    await expect(select).toBeEnabled();
    await expect(other.locator('.contact-meta')).toContainText('還沒指派');
  });

  test('改好「誰在追」以後焦點回到「更多」：背景更新照樣換上別人改的', async ({
    page
  }) => {
    await phone(page);
    await page.clock.install();
    const server = await serve(page, { contacts: PEOPLE() });
    await open(page);
    const item = row(page, 'appointment_a');
    const select = item.locator('select[data-contact-owner]');
    await summary(item).click();
    await select.focus();
    await select.selectOption('consultant_beta');
    await expect(page.locator('#status')).toContainText('由合成諮詢師乙追');
    await expect(summary(item)).toBeFocused();
    server.contacts[1]!.consultant = { consultantId: 'consultant_beta' };
    server.contacts[1]!.revision = 1;
    await reread(page);
    await expect(
      followRow(page, 'patient_c').locator('.contact-meta')
    ).toContainText('誰在追：合成諮詢師乙');
    await expect(page.locator('#sync-line')).not.toHaveClass(/is-waiting/);
    await expect(rare(item)).toBeVisible();
  });

  for (const [width, text] of [
    [320, 100],
    [360, 100],
    [390, 100],
    [412, 100],
    [320, 200],
    [390, 200]
  ] as const)
    test(`打開「更多」：外面的按鈕都留在原位，展開的在它們下面（${width}px、文字 ${text}%）`, async ({
      page
    }) => {
      await phone(page, width);
      await serve(page, { contacts: PEOPLE() });
      await open(page);
      if (text !== 100) await doubleText(page, text);
      for (const item of [
        row(page, 'appointment_a'),
        followRow(page, 'patient_c')
      ]) {
        const outside = async () => {
          await settle(page);
          return item.locator('.contact-acts').evaluate((acts) =>
            [
              ...acts.querySelectorAll(
                '[data-contact-more], .contact-often > button'
              )
            ].map((node) => {
              const { left, right, top, bottom } = node.getBoundingClientRect();
              const from = acts.getBoundingClientRect().top;
              return [left, right, top - from, bottom - from].map(Math.round);
            })
          );
        };
        const before = await outside();
        await summary(item).click();
        await expect(rare(item)).toBeVisible();
        expect(await outside()).toEqual(before);
        const [list, lowest] = await item
          .locator('.contact-acts')
          .evaluate((acts) => [
            acts.querySelector('[data-contact-rare]')!.getBoundingClientRect()
              .top,
            Math.max(
              ...[
                ...acts.querySelectorAll(':scope > *:not([data-contact-rare])')
              ].map((node) => node.getBoundingClientRect().bottom)
            )
          ]);
        expect(list).toBeGreaterThanOrEqual(lowest);
      }
    });

  /** 看完還沒登錄的一位、醫師要他回診還沒約的一位。 */
  const WAITING = () => [
    visit('appointment_visit_one'),
    visit('appointment_visit_two', {
      followUp: { decision: 'required', dueAt: null, current: true }
    })
  ];

  /** 每一顆按鈕：中心與四角點下去都是自己、彼此不重疊、字沒切掉、沒伸出畫面，也沒被底部選單蓋住。 */
  const misplaced = (item: Locator) => {
    return item.evaluate((node) => {
      const parts = [
        ...node.querySelectorAll<HTMLElement>('button, select, a')
      ].filter((part) => part.checkVisibility());
      const name = (part: Element) =>
        part.matches('select') ? '誰在追' : part.textContent.trim();
      const out: string[] = [];
      for (const part of parts) {
        part.scrollIntoView({ block: 'center', behavior: 'instant' });
        const box = part.getBoundingClientRect();
        // 往內一點：避開圓角外面那一小塊（半徑的三成）。
        const inset = 2 + 0.3 * parseFloat(getComputedStyle(part).borderRadius);
        const [left, right] = [box.left + inset, box.right - inset];
        const [top, bottom] = [box.top + inset, box.bottom - inset];
        const spots = [
          [(left + right) / 2, (top + bottom) / 2],
          [left, top],
          [right, top],
          [left, bottom],
          [right, bottom]
        ] as const;
        if (
          spots.some(
            ([x, y]) => !part.contains(document.elementFromPoint(x, y))
          )
        )
          out.push(`「${name(part)}」有地方點不到`);
        if (part.scrollWidth > part.clientWidth + 1)
          out.push(`「${name(part)}」的字被切掉`);
        for (const other of parts.slice(parts.indexOf(part) + 1)) {
          const next = other.getBoundingClientRect();
          if (
            Math.min(box.right, next.right) - Math.max(box.left, next.left) >
              1 &&
            Math.min(box.bottom, next.bottom) - Math.max(box.top, next.top) > 1
          )
            out.push(`「${name(part)}」和「${name(other)}」重疊`);
        }
        if (box.left < 0 || box.right > document.documentElement.clientWidth)
          out.push(`「${name(part)}」伸出畫面`);
      }
      return out;
    });
  };

  /**
   * 每次換寬度都量：兩種卡片的「更多」收起與打開（打開時外面的按鈕不動），再加整頁其他的
   * 按鈕（還沒登錄、還沒約的客人）。回傳哪裡不對。
   */
  const pressable = async (page: Page, widths: readonly number[]) => {
    const wrong: string[] = [];
    for (const width of widths) {
      await phone(page, width, 1024);
      const people = [row(page, 'appointment_a'), followRow(page, 'patient_c')];
      const folded = width <= 768;
      for (const item of people)
        await expect(summary(item)).toHaveCount(folded ? 1 : 0);
      await settle(page);
      wrong.push(
        ...(await misplaced(page.locator('#follow-up-section'))).map(
          (text) => `${width}px 整頁：${text}`
        )
      );
      for (const [index, item] of people.entries())
        for (const open of folded ? [false, true] : [false]) {
          const where = `${width}px 第 ${index + 1} 種卡片${open ? '打開' : '收起'}`;
          const outside = async () => {
            await settle(page);
            return item.locator('.contact-acts').evaluate((acts) =>
              [
                ...acts.querySelectorAll(
                  '[data-contact-more], [data-contact-outcome]'
                )
              ]
                .filter((node) => !node.closest('[data-contact-rare]'))
                .map((node) => {
                  const box = node.getBoundingClientRect();
                  const from = acts.getBoundingClientRect();
                  return [
                    box.left - from.left,
                    box.top - from.top,
                    box.width,
                    box.height
                  ].map(Math.round);
                })
            );
          };
          if (open) {
            const before = await outside();
            await summary(item).click();
            await expect(summary(item)).toHaveAttribute(
              'aria-expanded',
              'true'
            );
            const after = await outside();
            if (String(after) !== String(before))
              wrong.push(
                `${where}：外面的按鈕移動了，${JSON.stringify(before)} → ${JSON.stringify(after)}`
              );
          }
          const found = await misplaced(item);
          wrong.push(...found.map((text) => `${where}：${text}`));
          if (open) {
            await page.keyboard.press('Escape');
            await expect(summary(item)).toHaveAttribute(
              'aria-expanded',
              'false'
            );
          }
        }
    }
    return wrong;
  };

  for (const text of [100, 130, 160, 200])
    test(`每一種寬度，每一顆按鈕都點得到、不重疊；打開「更多」外面的不動（文字 ${text}%）`, async ({
      page
    }) => {
      await serve(page, { contacts: PEOPLE(), rows: WAITING() });
      await open(page);
      if (text !== 100) await doubleText(page, text);
      expect(
        await pressable(
          page,
          [320, 360, 390, 412, 480, 600, 767, 768, 769, 1024, 1280]
        )
      ).toEqual([]);
    });

  // iPhone Safari 的「aA」只放大文字，按鈕的高度與間距不變。
  test.describe('只放大文字', () => {
    test.use({ isMobile: true });
    for (const text of [130, 160, 175, 200])
      test(`每一種手機寬度，每一顆按鈕都點得到、不重疊（只放大文字 ${text}%）`, async ({
        page
      }) => {
        await serve(page, { contacts: PEOPLE(), rows: WAITING() });
        await phone(page, 390);
        await open(page);
        await onlyText(
          row(page, 'appointment_a').getByRole('button', { name: '沒接' }),
          text
        );
        expect(
          await pressable(page, [320, 340, 360, 390, 412, 480, 600, 768])
        ).toEqual([]);
      });
  });

  test('手機打開「登錄回診」：哪一天看完、看什麼，還是寫在名字下面，不跑到表單後面', async ({
    page
  }) => {
    await serve(page, {
      contacts: [],
      rows: [visit('appointment_visit_one')]
    });
    await phone(page, 390);
    await open(page);
    const item = page.locator('[data-followup-row]').first();
    const layout = () =>
      item.evaluate((node) =>
        [...node.children]
          .filter((part) => part.getBoundingClientRect().height > 0)
          .sort(
            (one, two) =>
              one.getBoundingClientRect().top - two.getBoundingClientRect().top
          )
          .map((part) => part.classList[0])
          .filter((name) => name !== 'contact-acts')
      );
    expect(await layout()).toEqual(['contact-who', 'contact-why']);
    await item.getByRole('button', { name: '登錄回診' }).click();
    await expect(item.locator('.followup-form')).toBeVisible();
    expect(await layout()).toEqual([
      'contact-who',
      'contact-why',
      'followup-form'
    ]);
  });

  test('320 寬、文字 200%：標點不在行首，去年的日期不從中間斷開', async ({
    page
  }) => {
    await page.clock.install({ time: new Date('2027-01-02T10:00:00+08:00') });
    await serve(page, {
      contacts: [contact('appointment_late', { reason: 'overdue' })],
      rows: [
        visit('appointment_visit_one', {
          startsAt: '2026-12-31T04:30:00.000Z',
          endsAt: '2026-12-31T05:00:00.000Z'
        })
      ]
    });
    await phone(page, 320);
    await open(page);
    await doubleText(page);
    const list = page.locator('[data-followup-row]').first();
    await expect(list).toContainText('2026年12月31日（四）12:30 看完');
    const lines = await textLines(
      page.locator(
        '#follow-up-section :is(h2, h3, .contact-aside, .contact-why)'
      )
    );
    expect(
      lines
        .map((line) => line.trim())
        .filter((line) => /^[，。、；：）]/.test(line))
    ).toEqual([]);
    expect(
      await splitWords(page, '#follow-up-section', '.contact-line')
    ).toEqual([]);
  });

  /** 打開「登錄回診」、選「要回診」，量每個下拉選單的每一個選項。 */
  const cutInForm = async (
    page: Page,
    widths: readonly number[],
    grow: (form: Locator) => Promise<void>
  ) => {
    await serve(page, {
      contacts: [],
      rows: [visit('appointment_visit_one')]
    });
    await phone(page, widths[0]);
    await open(page);
    await page.getByRole('button', { name: '登錄回診' }).click();
    const form = page.locator('.followup-form');
    await form.locator('select[name="status"]').selectOption('required');
    await expect(form.locator('.sc-month')).toBeVisible();
    await grow(form);
    const cut: string[] = [];
    for (const width of widths) {
      await phone(page, width, 1024);
      cut.push(
        ...(await cutOptions(form)).map((text) => `${width}px：${text}`)
      );
    }
    return cut;
  };

  test('登錄回診的下拉選單，每個選項的字都看得完整（文字 200%）', async ({
    page
  }) => {
    expect(
      await cutInForm(page, [320, 375, 390, 768, 769, 1280], () =>
        doubleText(page)
      )
    ).toEqual([]);
  });

  test.describe('登錄回診：只放大文字', () => {
    test.use({ isMobile: true });
    test('下拉選單每個選項的字都看得完整（只放大文字 200%）', async ({
      page
    }) => {
      expect(
        await cutInForm(page, [320, 375, 390, 600, 768], (form) =>
          onlyText(form.locator('button[type="submit"]'), 200)
        )
      ).toEqual([]);
    });
  });

  test('換寬度時焦點留在同一位客人，不掉到頁首', async ({ page }) => {
    await serve(page, { contacts: PEOPLE() });
    await open(page);
    const item = row(page, 'appointment_a');
    const acts = item.locator('.contact-acts');
    for (const name of ['不要再聯絡', '之後再打']) {
      await phone(page, 1280, 800);
      await expect(summary(item)).toHaveCount(0);
      await item.getByRole('button', { name, exact: true }).focus();
      await phone(page, 640, 800);
      await expect(summary(item), name).toBeFocused();
    }
    await phone(page, 900, 800);
    await expect(summary(item)).toHaveCount(0);
    await expect(acts.getByRole('button').first()).toBeFocused();
    // 兩種寬度都有的那一顆，焦點不動。
    const missed = item.getByRole('button', { name: '沒接', exact: true });
    await missed.focus();
    await phone(page, 640, 800);
    await expect(summary(item)).toHaveCount(1);
    await expect(missed).toBeFocused();
  });

  test('視窗剛好 768 寬：「更多」點得開，裡面三樣都用得到', async ({
    page
  }) => {
    await phone(page, 768, 1024);
    const server = await serve(page, { contacts: PEOPLE() });
    await open(page);
    const item = row(page, 'appointment_a');
    await summary(item).click();
    await expect(rare(item)).toBeVisible();
    await item
      .locator('select[data-contact-owner]')
      .selectOption('consultant_beta');
    await expect(page.locator('#status')).toContainText('由合成諮詢師乙追');
    await item.getByRole('button', { name: '不要再聯絡' }).click();
    const dialog = page.locator('.confirm-dialog');
    await dialog.getByRole('button', { name: '返回' }).click();
    await expect(dialog).toBeHidden();
    await item.getByRole('button', { name: '之後再打' }).click();
    await expect(item.locator('input[type="date"]')).toBeFocused();
    expect(server.posted).toHaveLength(1);
  });

  test('「之後再打」照樣先選日期；按「先不要」焦點回到「更多」', async ({
    page
  }) => {
    await phone(page);
    const server = await serve(page, { contacts: PEOPLE() });
    await open(page);
    const item = row(page, 'appointment_a');
    const later = item.getByRole('button', { name: '之後再打', exact: true });
    await summary(item).click();
    await later.click();
    const input = item.locator('input[type="date"]');
    await expect(input).toBeFocused();
    await expect(rare(item)).toBeHidden();
    await item.getByRole('button', { name: '先不要' }).click();
    await expect(summary(item)).toBeFocused();
    await summary(item).click();
    await later.click();
    const day = taipeiDay(5);
    await input.fill(day);
    await item.getByRole('button', { name: '記下，之後再打' }).click();
    await expect(page.locator('#status')).toContainText('之後再打');
    expect(server.posted).toHaveLength(1);
    expect(server.posted[0]!.body).toMatchObject({
      outcome: 'call_later',
      nextCallOn: day
    });
  });

  test('「不要再聯絡」照樣先問；返回時「更多」還開著、焦點在原本那顆', async ({
    page
  }) => {
    await phone(page);
    const server = await serve(page, { contacts: PEOPLE() });
    await open(page);
    const item = row(page, 'appointment_a');
    const stop = item.getByRole('button', { name: '不要再聯絡' });
    await summary(item).click();
    await stop.click();
    const dialog = page.locator('.confirm-dialog');
    await dialog.getByRole('button', { name: '返回' }).click();
    await expect(dialog).toBeHidden();
    await expect(rare(item)).toBeVisible();
    await expect(stop).toBeFocused();
    // Escape 先關確認框，「更多」不跟著收。
    await stop.click();
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(rare(item)).toBeVisible();
    expect(server.posted).toHaveLength(0);
    await stop.click();
    await dialog.getByRole('button', { name: '不要再聯絡' }).click();
    await expect(page.locator('#status')).toContainText(
      '合成客人a：不要再聯絡'
    );
    expect(server.posted.map(({ body }) => body.outcome)).toEqual([
      'do_not_contact'
    ]);
  });

  test('背景重讀換了名單：打開著的「更多」、選到一半的日期都還在，畫面不跳', async ({
    page
  }) => {
    await phone(page);
    await page.clock.install();
    const server = await serve(page, { contacts: PEOPLE() });
    await open(page);
    const item = row(page, 'appointment_a');
    const other = row(page, 'appointment_g');
    const input = other.locator('input[type="date"]');
    const day = taipeiDay(4);
    await other.getByRole('button', { name: '沒接' }).click();
    await input.fill(day);
    await summary(item).click();
    await expect(rare(item)).toBeVisible();
    // 填到一半：整次更新都先等。
    await reread(page);
    await expect(page.locator('#sync-line')).toHaveClass(/is-waiting/);
    await expect(rare(item)).toBeVisible();
    await expect(input).toHaveValue(day);
    await other.getByRole('button', { name: '先不要' }).click();

    await summary(item).click();
    await expect(rare(item)).toBeVisible();
    await waitForScrollIdle(page);
    const scrolled = await page.evaluate(() => window.scrollY);
    // 同事改了另一位：整張名單會重畫。
    server.contacts[1]!.consultant = { consultantId: 'consultant_beta' };
    server.contacts[1]!.revision = 1;
    await reread(page);
    await expect(
      followRow(page, 'patient_c').locator('.contact-meta')
    ).toContainText('誰在追：合成諮詢師乙');
    await expect(rare(item)).toBeVisible();
    await expect(summary(item)).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(scrolled);
  });

  for (const [width, height, large] of [
    [320, 568, false],
    [320, 568, true],
    [390, 844, false],
    [390, 844, true]
  ] as const)
    test(`最後一位的「更多」打開後整塊看得到，不被底部選單蓋住（${width}px${large ? '，文字 200%' : ''}）`, async ({
      page
    }) => {
      await phone(page, width, height);
      await serve(page, { contacts: PEOPLE() });
      await open(page);
      if (large) await doubleText(page);
      const item = row(page, 'appointment_g');
      await summary(item).scrollIntoViewIfNeeded();
      await summary(item).click();
      await expect(rare(item)).toBeVisible();
      await waitForScrollIdle(page);
      const parts = item.locator('.contact-acts :is(button, select)');
      await expect(parts).toHaveCount(6);
      const seen = () =>
        parts.evaluateAll((nodes) =>
          nodes.map((node) => {
            const box = node.getBoundingClientRect();
            const name = (node.textContent ?? '').trim().slice(0, 6);
            const cut =
              box.left < 0 ||
              box.right > document.documentElement.clientWidth ||
              node.scrollWidth > node.clientWidth + 1;
            return { name, cut, small: box.height < 44 };
          })
        );
      expect((await seen()).filter(({ cut, small }) => cut || small)).toEqual(
        []
      );
      // 一顆一顆點得到：上面沒有別的東西。
      // 捲到中間再量：WebKit 的 scrollIntoViewIfNeeded 不避開底部選單，頁尾留得夠才捲得上來。
      for (const part of await parts.all()) {
        await part.evaluate((node) =>
          node.scrollIntoView({ block: 'center', behavior: 'instant' })
        );
        expect(
          await part.evaluate((node) => {
            const box = node.getBoundingClientRect();
            const top = document.elementFromPoint(
              box.left + box.width / 2,
              box.top + box.height / 2
            );
            return node.contains(top);
          })
        ).toBe(true);
      }
      if (!large) {
        // 打開的當下就看得到整塊，不用自己捲。
        await page.keyboard.press('Escape');
        await summary(item).click();
        await waitForScrollIdle(page);
        const bottom = await item
          .locator('[data-contact-rare]')
          .evaluate((node) => node.getBoundingClientRect().bottom);
        const dock = await page
          .locator('#workspace-navigation')
          .evaluate((node) => node.getBoundingClientRect().top);
        expect(bottom).toBeLessThanOrEqual(dock);
      }
      expect(
        await page.evaluate(() =>
          [...document.querySelectorAll('.contact-row *')]
            .filter(
              (node) =>
                node.getBoundingClientRect().right >
                document.documentElement.clientWidth
            )
            .map((node) => node.outerHTML.slice(0, 80))
        )
      ).toEqual([]);
    });

  test('電腦版不變：四顆都在外面，沒有「更多」；手機轉寬就換回來', async ({
    page
  }) => {
    await phone(page, 1280, 800);
    await serve(page, { contacts: PEOPLE() });
    await open(page);
    const item = row(page, 'appointment_a');
    const outside = async () => {
      await expect(summary(item)).toHaveCount(0);
      await expect(item.locator('.contact-acts > button')).toHaveText([
        '不要再聯絡',
        '之後再打',
        '沒接',
        '聯絡到了'
      ]);
      await expect(
        item.locator('.contact-meta select[data-contact-owner]')
      ).toBeVisible();
    };
    await outside();
    await phone(page, 768, 900);
    await expect(summary(item)).toHaveCount(1);
    await phone(page, 769, 900);
    await outside();
  });
});

test.describe('followup page: register a follow-up and book it', () => {
  const decided = (page: Page, id: string) =>
    page.locator(`[data-follow-up-form="${id}"]`);

  test('the form opens in place; leaving the day empty records only the decision', async ({
    page
  }) => {
    const server = await serve(page, {
      rows: [visit('appointment_visit_one')]
    });
    await open(page);
    await expect(decided(page, 'appointment_visit_one')).toHaveCount(0);
    await page.getByRole('button', { name: '登錄回診' }).click();
    const form = decided(page, 'appointment_visit_one');
    await expect(form).toBeVisible();
    await expect(form.locator('select[name="wait"]')).toBeHidden();
    await form.locator('select[name="status"]').selectOption('required');
    await expect(form.locator('select[name="wait"] option')).toHaveText([
      '不填',
      '一週',
      '兩週',
      '一個月',
      '三個月',
      '半年',
      '自己選日期'
    ]);
    await form.getByRole('button', { name: '儲存回診指示' }).click();
    await expect(page.locator('#status')).toContainText('回診指示已登錄');
    expect(server.posted[0].body).toEqual({
      idempotencyKey: expect.stringMatching(/^idem_/),
      decision: 'required'
    });
    // 登錄完，換到「醫師要他回診，還沒約」
    await expect(
      page.locator('[data-followup-pending-row="appointment_visit_one"]')
    ).toBeVisible();
    await expect(page.locator('[data-followup-pending-row]')).toContainText(
      '醫師沒有指定日期'
    );
  });

  test('a half filled form survives turning the phone and a background refresh', async ({
    page
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await serve(page, { rows: [visit('appointment_visit_one')] });
    await open(page);
    await page.getByRole('button', { name: '登錄回診' }).click();
    const form = decided(page, 'appointment_visit_one');
    await form.locator('select[name="status"]').selectOption('required');
    await form.locator('select[name="wait"]').selectOption('14');
    for (const size of [
      { width: 844, height: 390 },
      { width: 390, height: 844 }
    ]) {
      await page.setViewportSize(size);
      await page.waitForTimeout(200);
      await expect(form.locator('select[name="status"]')).toHaveValue(
        'required'
      );
      await expect(form.locator('select[name="wait"]')).toHaveValue('14');
    }
    const refreshed = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/v1/bookings' &&
        response.request().method() === 'GET'
    );
    await page.evaluate(() => document.getElementById('sync-refresh')?.click());
    await refreshed;
    await page.waitForTimeout(400);
    await expect(form.locator('select[name="status"]')).toHaveValue('required');
    await expect(form.locator('select[name="wait"]')).toHaveValue('14');
  });

  test('opening another one keeps what was filled in the first', async ({
    page
  }) => {
    await serve(page, {
      rows: [visit('appointment_visit_one'), visit('appointment_visit_two')]
    });
    await open(page);
    const item = (id: string) => page.locator(`[data-followup-row="${id}"]`);
    await item('appointment_visit_one')
      .getByRole('button', { name: '登錄回診' })
      .click();
    const form = decided(page, 'appointment_visit_one');
    await form.locator('select[name="status"]').selectOption('required');
    await form.locator('select[name="wait"]').selectOption('30');
    await item('appointment_visit_two')
      .getByRole('button', { name: '登錄回診' })
      .click();
    await expect(decided(page, 'appointment_visit_two')).toBeVisible();
    await expect(form.locator('select[name="status"]')).toHaveValue('required');
    await expect(form.locator('select[name="wait"]')).toHaveValue('30');
    // 收起第二位，第一位也還在。
    await item('appointment_visit_two')
      .getByRole('button', { name: '先不登錄' })
      .click();
    await expect(form.locator('select[name="wait"]')).toHaveValue('30');
  });

  test('a save that fails keeps the form and what was filled', async ({
    page
  }) => {
    await serve(page, {
      rows: [visit('appointment_visit_one'), visit('appointment_visit_two')]
    });
    await open(page);
    await page.route('**/v1/bookings/*/follow-up', (route) => route.abort());
    const first = page.locator('[data-followup-row="appointment_visit_one"]');
    await first.getByRole('button', { name: '登錄回診' }).click();
    const form = decided(page, 'appointment_visit_one');
    await form.locator('select[name="status"]').selectOption('required');
    await form.locator('select[name="wait"]').selectOption('30');
    await form.getByRole('button', { name: '儲存回診指示' }).click();
    await expect(page.locator('#status .inline-retry')).toBeVisible();
    // 打開另一位會重畫整份清單：沒存成的那一位不能跟著收掉。
    await page
      .locator('[data-followup-row="appointment_visit_two"]')
      .getByRole('button', { name: '登錄回診' })
      .click();
    await expect(form.locator('select[name="wait"]')).toHaveValue('30');
  });

  // 甲還在存，就去填乙：甲收下了才收起來，沒收下就一直留著；乙不受影響。
  test.describe('前一位還在存，又去填另一位', () => {
    const one = (page: Page) => decided(page, 'appointment_visit_one');
    const two = (page: Page) => decided(page, 'appointment_visit_two');
    const save = (form: Locator) =>
      form.locator('.follow-up-submit button').last();
    const openForm = (page: Page, id: string) =>
      page
        .locator(`[data-followup-row="${id}"]`)
        .getByRole('button', { name: '登錄回診' })
        .click();

    /** 甲填好送出、扣住回應；`answer` 決定伺服器怎麼回，之後的照常收下。 */
    async function sending(page: Page) {
      const answered = Promise.withResolvers<void>();
      const keys: string[] = [];
      let reply: ((route: Route) => Promise<void>) | undefined;
      await serve(page, {
        // 上面有要打電話的客人，頁面夠長才量得出有沒有跳。
        contacts: ['a', 'b', 'c', 'd'].map((id) =>
          contact(`appointment_${id}`)
        ),
        rows: [
          visit('appointment_visit_one', {
            patient: { name: '林淑芬', phone: '0912000333' }
          }),
          visit('appointment_visit_two', {
            patient: { name: '陳志豪', phone: '0912000444' }
          })
        ]
      });
      await page.route('**/v1/bookings/*/follow-up', async (route) => {
        keys.push(route.request().postDataJSON().idempotencyKey);
        if (keys.length > 1) return route.fallback();
        await answered.promise;
        return reply === undefined ? route.fallback() : reply(route);
      });
      await open(page);
      await openForm(page, 'appointment_visit_one');
      await one(page).locator('select[name="status"]').selectOption('required');
      await one(page).locator('select[name="wait"]').selectOption('30');
      await save(one(page)).click();
      await expect.poll(() => keys.length).toBe(1);
      return {
        keys,
        answer: (how?: (route: Route) => Promise<void>) => {
          reply = how;
          answered.resolve();
        }
      };
    }
    async function fillTwo(page: Page) {
      await openForm(page, 'appointment_visit_two');
      await two(page).locator('select[name="status"]').selectOption('required');
      await two(page).locator('select[name="wait"]').selectOption('custom');
      const day = two(page).locator('input[name="customDate"]');
      await day.fill(taipeiDay(20));
      await day.focus();
      await settle(page);
      return day;
    }

    for (const width of [390, 1280])
      test(`兩張都在、「儲存中…」只在前一位；存好只收前一位，正在填的那一格不動（${width}px）`, async ({
        page
      }) => {
        await page.setViewportSize({ width, height: 844 });
        const first = await sending(page);
        const day = await fillTwo(page);
        await expect(one(page).locator('select[name="wait"]')).toHaveValue(
          '30'
        );
        await expect(save(one(page))).toHaveText('儲存中…');
        await expect(save(one(page))).toBeDisabled();
        await expect(save(two(page))).toHaveText('儲存回診指示');
        await expect(save(two(page))).toBeEnabled();
        const before = (await day.boundingBox())!.y;
        first.answer();
        await expect(page.locator('#status')).toContainText('回診指示已登錄');
        await expect(one(page)).toHaveCount(0);
        await settle(page);
        await expect(day).toBeFocused();
        await expect(day).toHaveValue(taipeiDay(20));
        expect(Math.abs((await day.boundingBox())!.y - before)).toBeLessThan(1);
      });

    for (const [name, how, said, sameKey] of [
      [
        '被拒絕',
        (route: Route) =>
          route.fulfill({
            status: 409,
            json: { error: { code: 'CONFLICT', message: '這筆資料剛改過。' } }
          }),
        '這筆資料剛改過。',
        false
      ],
      ['斷線', (route: Route) => route.abort(), '目前無法連線', true],
      [
        '不確定有沒有存到',
        (route: Route) =>
          route.fulfill({
            status: 503,
            json: { error: { code: 'SERVICE_UNAVAILABLE' } }
          }),
        '服務暫時無法使用',
        true
      ]
    ] as const)
      test(`前一位${name}：兩張填的都還在，看得到原因，可以再按一次`, async ({
        page
      }) => {
        const first = await sending(page);
        const day = await fillTwo(page);
        first.answer(how);
        await expect(page.locator('#status')).toContainText(said);
        // 兩張表單都在畫面上：要說得出是哪一位。
        await expect(page.locator('#status')).toContainText('林淑芬');
        await expect(page.locator('#status')).not.toContainText('陳志豪');
        await expect(one(page).locator('select[name="wait"]')).toHaveValue(
          '30'
        );
        await expect(day).toBeFocused();
        await expect(day).toHaveValue(taipeiDay(20));
        await save(one(page)).click();
        await expect(page.locator('#status')).toContainText('回診指示已登錄');
        await expect(one(page)).toHaveCount(0);
        await expect(day).toHaveValue(taipeiDay(20));
        // 不確定的要沿用同一把識別值，不會存成兩次；確定被拒絕的是新的一次。
        expect(first.keys[1] === first.keys[0]).toBe(sameKey);
      });

    test('等的時候換到別頁再回來，才被拒絕：填的還在', async ({ page }) => {
      const first = await sending(page);
      await showPanel(page, 'overview');
      await showPanel(page, 'follow-up-section');
      await expect(one(page).locator('select[name="wait"]')).toHaveValue('30');
      first.answer((route) =>
        route.fulfill({
          status: 409,
          json: { error: { code: 'CONFLICT', message: '這筆資料剛改過。' } }
        })
      );
      await expect(page.locator('#status')).toContainText('這筆資料剛改過。');
      await expect(one(page).locator('select[name="wait"]')).toHaveValue('30');
    });
  });

  test('往下捲著，按「先不登錄」收起眼前這一張：頁面不往上跳', async ({
    page
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await serve(page, {
      contacts: ['a', 'b', 'c', 'd'].map((id) => contact(`appointment_${id}`)),
      // 下面還有好幾位：收起來之後頁面還是夠長，不會因為到底了才被拉回去。
      rows: ['one', 'two', 'three', 'four', 'five', 'six', 'seven'].map((id) =>
        visit(`appointment_visit_${id}`)
      )
    });
    await open(page);
    await page
      .locator('[data-followup-row="appointment_visit_one"]')
      .getByRole('button', { name: '登錄回診' })
      .click();
    const form = decided(page, 'appointment_visit_one');
    const close = form.getByRole('button', { name: '先不登錄' });
    await close.scrollIntoViewIfNeeded();
    // Safari 按下按鈕不會聚焦：先聚焦，三種瀏覽器量到的才是同一件事。
    await close.focus();
    await waitForScrollIdle(page);
    const above = page.locator('#follow-up-workflow-heading');
    const before = (await above.boundingBox())!.y;
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(200);
    await close.click();
    await expect(form).toHaveCount(0);
    await settle(page);
    expect(Math.abs((await above.boundingBox())!.y - before)).toBeLessThan(1);
  });

  test('登錄被拒時寫出是哪一種原因，填好的內容還在', async ({ page }) => {
    await serve(page, { rows: [visit('appointment_visit_one')] });
    await open(page);
    const refusals = [
      [
        'FOLLOW_UP_ALREADY_SCHEDULED',
        '這位患者還有一筆回診預約沒處理，現在不能登錄這一次的回診指示。請先把那一筆完成看診、標記爽約或取消，再回來登錄。'
      ],
      [
        'FOLLOW_UP_NEWER_VISIT',
        '這位患者的回診已經以較新的一次看診為準，這一次不用再登錄。要登錄或修改，請改用較新的那一次。'
      ]
    ] as const;
    let sent = 0;
    await page.route('**/v1/bookings/*/follow-up', (route) => {
      const [reason, message] = refusals[sent++]!;
      return route.fulfill({
        status: 409,
        json: { error: { code: 'CONFLICT', message, reason } }
      });
    });
    await page.getByRole('button', { name: '登錄回診' }).click();
    const form = decided(page, 'appointment_visit_one');
    await form.locator('select[name="status"]').selectOption('required');
    await form.locator('select[name="wait"]').selectOption('30');
    for (const [, message] of refusals) {
      await form.getByRole('button', { name: '儲存回診指示' }).click();
      await expect(page.locator('#status')).toContainText(message);
      await expect(form.locator('select[name="wait"]')).toHaveValue('30');
    }
    expect(sent).toBe(refusals.length);
  });

  test('about two weeks becomes a bookable day; a closed day is refused before anything is sent', async ({
    page
  }) => {
    const server = await serve(page, {
      rows: [visit('appointment_visit_one')]
    });
    await open(page);
    await page.getByRole('button', { name: '登錄回診' }).click();
    const form = decided(page, 'appointment_visit_one');
    await form.locator('select[name="status"]').selectOption('required');
    // 週日休診
    const sunday = (() => {
      for (let step = 1; step < 9; step += 1) {
        const day = taipeiDay(step);
        if (new Date(`${day}T00:00:00Z`).getUTCDay() === 0) return day;
      }
      throw new Error('no sunday');
    })();
    await form.locator('select[name="wait"]').selectOption('custom');
    await form.locator('input[name="customDate"]').fill(sunday);
    await form.getByRole('button', { name: '儲存回診指示' }).click();
    // 錯在哪裡就寫在日期欄位正下方，不只在頁首。
    const wrong = form.locator('[data-wait-error]');
    await expect(wrong).toHaveText('那天沒有門診，請改選別天。');
    await expect(form.locator('input[name="customDate"]')).toBeFocused();
    expect(server.posted).toHaveLength(0);
    await form.locator('select[name="wait"]').selectOption('14');
    await form.getByRole('button', { name: '儲存回診指示' }).click();
    await expect(page.locator('#status')).toContainText('回診指示已登錄');
    await expect(form.locator('[data-wait-error]:visible')).toHaveCount(0);
    expect(server.posted[0].body.dueDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(server.posted[0].body.dueTime).toMatch(/:(15|45)$/);
    expect(server.posted[0].body.dueDate >= taipeiDay(14)).toBe(true);
  });

  test('booking on the spot sends how the patient was told, and asks for it first', async ({
    page
  }) => {
    const server = await serve(page, {
      rows: [visit('appointment_visit_one')]
    });
    await open(page);
    await page.getByRole('button', { name: '登錄回診' }).click();
    const form = decided(page, 'appointment_visit_one');
    await form.locator('select[name="status"]').selectOption('required');
    const notice = form.locator('select[name="noticeChannel"]');
    await expect(notice).toBeHidden();
    await chooseCalendarSlot(form.locator('[data-slot-host]'));
    await expect(notice).toBeVisible();
    await form.getByRole('button', { name: '儲存回診指示' }).click();
    await expect(page.locator('#status')).toContainText('請選擇告知方式');
    expect(server.posted).toHaveLength(0);
    await notice.selectOption('phone');
    await form.getByRole('button', { name: '儲存回診指示' }).click();
    await expect(page.locator('#status')).toContainText(
      new RegExp(`回診已預約：${said(hours(72)).slice(0, -5)}\\d\\d:\\d\\d。`)
    );
    const booking = server.posted.find((item) => item.path === '/v1/bookings')!;
    expect(booking.body).toMatchObject({
      bookingKind: 'follow_up',
      noticeChannel: 'phone'
    });
  });

  // #864 r1-web-5：約不成的那一格不能還留在月曆上，重選之後也只送一次。
  test('時段剛被別人約走：說明寫在月曆旁，那一格不再列出，重選只送一次', async ({
    page
  }) => {
    const server = await serve(page, {
      rows: [visit('appointment_visit_one')],
      moreFollowUpSlots: [96],
      bookingFails: [
        {
          status: 409,
          error: {
            code: 'CONFLICT',
            message: '這個時段剛被預約走，請另選時段。',
            reason: 'SLOT_TAKEN'
          }
        }
      ]
    });
    await open(page);
    await page.getByRole('button', { name: '登錄回診' }).click();
    const form = decided(page, 'appointment_visit_one');
    await form.locator('select[name="status"]').selectOption('required');
    const calendar = form.locator('[data-slot-host]');
    await chooseCalendarSlot(calendar, 'slot_followup_open');
    await form.locator('select[name="noticeChannel"]').selectOption('phone');
    await form.getByRole('button', { name: '儲存回診指示' }).click();
    // 前面寫的是看診那一天，被約走的是新選的時段：寫出是哪一個。
    const taken =
      /已記錄需要回診，但 (?:\d{4}年)?\d+月\d+日（.）\d\d:\d\d 剛被約走了。請改選別的時段，再按「儲存回診指示」。$/;
    await expect(form.locator('[data-follow-up-slot-note]')).toHaveText(taken);
    await expect(page.locator('#status')).toHaveText(taken);
    await expect(form.locator('[name="followUpSlotId"]')).toHaveValue('');
    await expect(calendar.locator('.sc-picked')).toHaveText('');
    await expect(
      calendar.locator('[data-select-slot="slot_followup_open"]')
    ).toHaveCount(0);
    await chooseCalendarSlot(calendar, 'slot_followup_96');
    await form.locator('select[name="noticeChannel"]').selectOption('phone');
    await form.getByRole('button', { name: '儲存回診指示' }).click();
    await expect(page.locator('#status')).toContainText('回診已預約');
    const sent = server.posted.map((item) => item.path.split('/').pop());
    // 回診指示一次、約兩次（第一次被拒絕）。
    expect(sent).toEqual(['follow-up', 'bookings', 'bookings']);
  });

  test('登錄回診順便約，不是被約走的原因：照伺服器的話寫，下一步不混在一起', async ({
    page
  }) => {
    await serve(page, {
      rows: [visit('appointment_visit_one')],
      bookingFails: [
        {
          status: 409,
          error: {
            code: 'CONFLICT',
            message: '這個時段太近了，不能再約。',
            reason: 'SLOT_TOO_SOON'
          }
        }
      ]
    });
    await open(page);
    await page.getByRole('button', { name: '登錄回診' }).click();
    const form = decided(page, 'appointment_visit_one');
    await form.locator('select[name="status"]').selectOption('required');
    await chooseCalendarSlot(
      form.locator('[data-slot-host]'),
      'slot_followup_open'
    );
    await form.locator('select[name="noticeChannel"]').selectOption('phone');
    await form.getByRole('button', { name: '儲存回診指示' }).click();
    await expect(form.locator('[data-follow-up-slot-note]')).toHaveText(
      '已記錄需要回診，但時段沒有約成：這個時段太近了，不能再約。請先處理，再按「儲存回診指示」。'
    );
  });

  // #864 r1-web-5：改期面板同樣不能留著被約走的那一格。
  test('改期的新時段剛被別人約走：那一格不再列出，選好的對象還在，重選就改成', async ({
    page
  }) => {
    const server = await serve(page, {
      rows: [
        visit('appointment_move', {
          status: 'confirmed',
          bookingKind: 'follow_up',
          startsAt: hours(24),
          endsAt: hours(24.5)
        })
      ],
      moreFollowUpSlots: [96],
      bookingFails: [
        {
          status: 409,
          error: {
            code: 'CONFLICT',
            message: '這個時段剛被預約走，請另選時段。',
            reason: 'SLOT_TAKEN'
          }
        }
      ]
    });
    await open(page);
    await showPanel(page, 'appointments-section');
    await showAllAppointments(page);
    const card = page.locator(
      '#appointments [data-appointment-card="appointment_move"]'
    );
    const form = await openRescheduleFromCard(page, card);
    await chooseWho(form, 'clinic');
    await chooseCalendarSlot(form, 'slot_followup_open');
    await form.locator('button[type="submit"]').click();
    // 前面是原本的時段，被約走的是新選的那一個。
    await expect(page.locator('#status')).toHaveText(
      /^合成客人看診 .+ 未改期：(?:\d{4}年)?\d+月\d+日（.）\d\d:\d\d 剛被約走了，請改選別的時段。$/
    );
    await expect(form.locator('[name="slotId"]')).toHaveValue('');
    await expect(
      form.locator('[data-select-slot="slot_followup_open"]')
    ).toHaveCount(0);
    await expect(form.locator('.appt-panel-who')).toHaveCount(1);
    await expect(
      form.locator('input[name$="hangeRequestedBy"][value="clinic"]')
    ).toBeChecked();
    // 失敗後會在背景重讀；讀完，標題下多一行「有新資料」。月曆留在原位（下一支測試）。
    await expect(page.locator('#sync-text')).toContainText('有新資料');
    await waitForScrollIdle(page);
    await chooseCalendarSlot(form, 'slot_followup_96');
    await form.locator('button[type="submit"]').click();
    await expect(page.locator('#status')).toContainText('預約已改期');
    expect(server.posted).toHaveLength(2);
  });

  for (const own of [true, false])
    test(`改期的新時段剛被別人約走，月曆換上新的，${own ? '瀏覽器自己會補捲動' : '瀏覽器不會補捲動'}：日期留在原來的位置，第一次按就有效`, async ({
      page
    }) => {
      // 被約走之後還留在同一個月的月曆：隔天已經是下個月，就用前一天。
      const month = taipeiDay(3).slice(0, 7);
      const ahead = taipeiDay(4).startsWith(month) ? 4 : 2;
      await serve(page, {
        rows: [
          visit('appointment_move', {
            status: 'confirmed',
            bookingKind: 'follow_up',
            startsAt: hours(24),
            endsAt: hours(24.5)
          })
        ],
        moreFollowUpSlots: [ahead * 24],
        bookingFails: [
          { status: 409, error: { code: 'CONFLICT', reason: 'SLOT_TAKEN' } }
        ]
      });
      await open(page);
      if (!own)
        await page.evaluate(() => {
          const sheet = new CSSStyleSheet();
          sheet.replaceSync('html, body { overflow-anchor: none !important; }');
          document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
        });
      await showPanel(page, 'appointments-section');
      await showAllAppointments(page);
      const form = await openRescheduleFromCard(
        page,
        page.locator('#appointments [data-appointment-card="appointment_move"]')
      );
      await chooseWho(form, 'clinic');
      await chooseCalendarSlot(form, 'slot_followup_open');
      const send = form.locator('button[type="submit"]');
      await send.evaluate((node) =>
        node.scrollIntoView({ block: 'end', behavior: 'instant' })
      );
      await waitForScrollIdle(page);
      // 還能約的那一天：重掛前後是同一天。
      const day = form.locator(`[data-slot-day="${taipeiDay(ahead)}"]`);
      const top = () =>
        day.evaluate((node) => node.getBoundingClientRect().top);
      const before = await top();
      await send.click();
      await expect(page.locator('#status')).toContainText('未改期');
      await expect(
        form.locator('[data-select-slot="slot_followup_open"]')
      ).toHaveCount(0);
      await expect(page.locator('#sync-text')).toContainText('有新資料');
      await waitForScrollIdle(page);
      expect(Math.abs((await top()) - before)).toBeLessThan(1.5);

      const scrolled = await page.evaluate(() => window.scrollY);
      await day.click();
      await expect(day).toHaveAttribute('aria-pressed', 'true');
      const time = form.locator(
        `[data-select-slot="slot_followup_${ahead * 24}"]`
      );
      await expect(time).toBeInViewport();
      // 當天的時段在下面：頁面只會往下捲到看得到它，不往回跳。
      await waitForScrollIdle(page);
      expect(await page.evaluate(() => window.scrollY)).toBeGreaterThanOrEqual(
        scrolled
      );
    });

  // 填到一半，標題下多出「有新資料」那一行時，手上的月曆不能往下掉：iPhone 的 Safari
  // 不會自己補捲動；會補的 WebKit 也晚一拍，按下去時才移位，那一下就不算。
  test('改期改到一半，上面多出「有新資料」那一行：月曆留在原來的位置', async ({
    page
  }) => {
    await serve(page, {
      rows: [
        visit('appointment_move', {
          status: 'confirmed',
          bookingKind: 'follow_up',
          startsAt: hours(24),
          endsAt: hours(24.5)
        })
      ],
      moreFollowUpSlots: [96],
      bookingFails: [
        { status: 409, error: { code: 'CONFLICT', reason: 'SLOT_TAKEN' } }
      ]
    });
    await open(page);
    // 沒有捲動錨定的瀏覽器：Chromium 用樣式關掉。
    await page.evaluate(() => {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync('html, body { overflow-anchor: none !important; }');
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    });
    await showPanel(page, 'appointments-section');
    await showAllAppointments(page);
    const form = await openRescheduleFromCard(
      page,
      page.locator('#appointments [data-appointment-card="appointment_move"]')
    );
    await chooseWho(form, 'clinic');
    await chooseCalendarSlot(form, 'slot_followup_open');
    // 失敗後的背景重讀先壓著，量好位置再放行。
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/v1/bookings?**', async (route) => {
      await held;
      await route.fallback();
    });
    await form.locator('button[type="submit"]').click();
    await expect(page.locator('#status')).toContainText('未改期');
    const day = form.locator('[data-slot-day]:not(.is-empty)').first();
    await day.evaluate((node) =>
      node.scrollIntoView({ block: 'center', behavior: 'instant' })
    );
    await waitForScrollIdle(page);
    const heading = page.locator('#appointments-section .section-heading');
    expect(
      await heading.evaluate((node) => node.getBoundingClientRect().bottom)
    ).toBeLessThan(0);
    const top = () => day.evaluate((node) => node.getBoundingClientRect().top);
    const before = await top();
    const height = (await heading.boundingBox())!.height;
    release();
    await expect(page.locator('#sync-text')).toContainText('有新資料');
    expect((await heading.boundingBox())!.height).toBeGreaterThan(height);
    expect(Math.abs((await top()) - before)).toBeLessThan(1.5);
  });

  // OWNER-ANSWERS-2026-12-27：到診結掉的那一件改回時放回；舊版伺服器不回這一欄。
  for (const [name, contactReopened, said] of [
    ['那一件放回了', true, '要打電話通知客人的那一件已回到「要聯絡的客人」。'],
    ['沒有要放回的', false, ''],
    ['舊版伺服器', undefined, '如果還沒通知客人新時間，請記得打電話。']
  ] as const)
    test(`到診按錯改回：${name}`, async ({ page }) => {
      await serve(page, {
        contactReopened,
        rows: [
          visit('appointment_back', {
            status: 'arrived',
            startsAt: hours(0),
            endsAt: hours(0.5)
          })
        ]
      });
      await open(page, 'admin');
      await showPanel(page, 'appointments-section');
      await showAllAppointments(page);
      const card = page.locator(
        '#appointments [data-appointment-card="appointment_back"]'
      );
      await openCard(card);
      await card.locator('[data-appointment-action="revert_arrival"]').click();
      const panel = card.locator('[data-appointment-form="revert"]');
      // 問原因之前先說改了會怎樣。
      await expect(panel).toHaveText(
        /^這一筆會變回還沒到診，預約時間不變；客人到了再按一次「到診」。為什麼要改回還沒到診？/
      );
      await panel.locator('select').selectOption({ index: 1 });
      await panel.getByRole('button', { name: '改回還沒到診' }).click();
      await expect(page.locator('#status')).toContainText(
        ` 已改回還沒到診。${said}`
      );
      if (contactReopened === false)
        await expect(page.locator('#status')).not.toContainText('打電話');
    });

  // #864 web-booking-modules-7
  for (const order of ['之前', '之後'])
    test(`自己登錄「要回診」，切回那張卡片${order}重讀完，都不會說「被別人改過」`, async ({
      page
    }) => {
      const today = taipeiDay();
      await serve(page, {
        rows: [
          visit('appointment_visit_one', {
            startsAt: `${today}T00:00:00.000+08:00`,
            endsAt: `${today}T00:30:00.000+08:00`
          })
        ]
      });
      await open(page);
      await showPanel(page, 'appointments-section');
      await showPanel(page, 'appointments-section');
      await showAllAppointments(page);
      const card = page.locator(
        '#appointments [data-appointment-card="appointment_visit_one"]'
      );
      await openCard(card);
      await showPanel(page, 'follow-up-section');
      await page.getByRole('button', { name: '登錄回診' }).click();
      const form = decided(page, 'appointment_visit_one');
      await form.locator('select[name="status"]').selectOption('required');
      // 存好之後會在背景重讀一次；先壓住，決定它在切回去之前還是之後到。
      let answer!: () => void;
      const held = new Promise<void>((resolve) => (answer = resolve));
      const list = /\/v1\/bookings(\?.*)?$/;
      await page.route(list, async (route) => {
        await held;
        await route.fallback();
      });
      const reread = page.waitForResponse(list);
      await form.getByRole('button', { name: '儲存回診指示' }).click();
      await expect(page.locator('#status')).toContainText('回診指示已登錄');
      if (order === '之前') {
        answer();
        await reread;
        await page.waitForTimeout(300);
      }
      await showPanel(page, 'appointments-section');
      answer();
      await page.locator('#sync-refresh').click();
      // 重讀之後才知道這是最新的指示：按鈕換成約回診，但不說有人改過。
      await expect(card.locator('[data-follow-up-book]')).toHaveCount(1);
      await expect(card.locator('[data-card-updated]')).toBeHidden();
    });

  for (const order of ['之前', '之後'])
    test(`登錄時當場約好回診，切回那張卡片${order}重讀完，也不會說「被別人改過」`, async ({
      page
    }) => {
      const today = taipeiDay();
      const server = await serve(page, {
        rows: [
          visit('appointment_visit_one', {
            startsAt: `${today}T00:00:00.000+08:00`,
            endsAt: `${today}T00:30:00.000+08:00`
          })
        ]
      });
      await open(page);
      await showPanel(page, 'appointments-section');
      await showPanel(page, 'appointments-section');
      await showAllAppointments(page);
      const card = page.locator(
        '#appointments [data-appointment-card="appointment_visit_one"]'
      );
      await openCard(card);
      await showPanel(page, 'follow-up-section');
      await page.getByRole('button', { name: '登錄回診' }).click();
      const form = decided(page, 'appointment_visit_one');
      await form.locator('select[name="status"]').selectOption('required');
      await chooseCalendarSlot(form.locator('[data-slot-host]'));
      await form.locator('select[name="noticeChannel"]').selectOption('phone');
      // 約好以後重讀，來源那一筆會記著約到哪一筆。
      const reread = () => {
        const source = server.rows[0]!;
        const patient = { name: '重讀後的客人', phone: '0912000222' };
        source.patient = patient;
        source.followUp.scheduledAppointmentId = 'appointment_followup_new';
        server.rows.push(
          visit('appointment_followup_new', {
            patient,
            status: 'confirmed',
            bookingKind: 'follow_up',
            slotId: 'slot_followup_open',
            patientId: source.patientId,
            startsAt: hours(72),
            endsAt: hours(72.5)
          })
        );
      };
      await form.getByRole('button', { name: '儲存回診指示' }).click();
      await expect(page.locator('#status')).toContainText('回診已預約');
      // 等存檔後的背景重讀結束，下一次按更新才會讀到新的內容。
      const refresh = async () => {
        await page.locator('#sync-refresh').click();
        await expect(page.locator('#sync-said')).not.toBeEmpty();
      };
      await refresh();
      if (order === '之前') {
        reread();
        await refresh();
      }
      await showPanel(page, 'appointments-section');
      if (order === '之後') {
        reread();
        await refresh();
      }
      await expect(card).toContainText('重讀後的客人');
      await expect(card.locator('[data-follow-up-book]')).toHaveCount(0);
      await expect(card.locator('[data-card-updated]')).toBeHidden();
    });

  test('按「約回診」，建立預約的樣式第一次抓不到，還沒按「重試」就重新整理資料：那位客人照樣帶過去', async ({
    page
  }) => {
    const today = taipeiDay();
    await serve(page, {
      rows: [
        visit('appointment_visit_one', {
          startsAt: `${today}T00:00:00.000+08:00`,
          endsAt: `${today}T00:30:00.000+08:00`,
          patient: { name: '合成客人回診', phone: '0912000222' },
          followUp: { decision: 'required', dueAt: null, current: true }
        })
      ]
    });
    await open(page);
    await showPanel(page, 'appointments-section');
    await showAllAppointments(page);
    const card = page.locator(
      '#appointments [data-appointment-card="appointment_visit_one"]'
    );
    await openCard(card);
    await page.route('**/workbench-booking*.css', (route) => route.abort(), {
      times: 1
    });
    await card.locator('[data-follow-up-book]').click();
    await expect(page.locator('#booking-loading')).toContainText(
      '建立預約目前無法載入'
    );
    await page.locator('#sync-refresh').click();
    await expect(page.locator('.booking-known')).toContainText('合成客人回診');
  });

  // #864 web-booking-modules-8
  test('醫師希望的日期已經過了：調整時帶出來並說明，沒改就存不會把日期清掉', async ({
    page
  }) => {
    const past = taipeiDay(-2);
    const server = await serve(page, {
      rows: [
        visit('appointment_visit_one', {
          startsAt: hours(-100),
          endsAt: hours(-99.5),
          followUp: {
            decision: 'required',
            dueAt: `${past}T11:15:00.000+08:00`,
            current: true
          }
        })
      ]
    });
    await open(page);
    await page.getByRole('button', { name: '調整' }).click();
    const form = decided(page, 'appointment_visit_one');
    await expect(form.locator('input[name="customDate"]')).toHaveValue(past);
    await expect(form.locator('[data-follow-up-custom]')).toContainText(
      '已經過了。請改日期，或改選「不填」。'
    );
    await form.getByRole('button', { name: '儲存回診指示' }).click();
    await expect(form.locator('[data-wait-error]')).toHaveText(
      '請選今天以後的日期。'
    );
    expect(server.posted).toHaveLength(0);
    // 「不改了」就放在儲存旁邊；收起來之後焦點回到「調整」。
    await form.getByRole('button', { name: '不改了' }).click();
    await expect(form).toHaveCount(0);
    await expect(page.getByRole('button', { name: '調整' })).toBeFocused();
  });

  // #864 r1-web-6：時段沒約成之後改了指示，要一起記下。
  test('時段沒約成後改了「大概多久以後」，再送會記下新的', async ({ page }) => {
    const server = await serve(page, {
      rows: [visit('appointment_visit_one')],
      bookingFails: [{ status: 503, error: { code: 'SERVICE_UNAVAILABLE' } }]
    });
    await open(page);
    await page.getByRole('button', { name: '登錄回診' }).click();
    const form = decided(page, 'appointment_visit_one');
    await form.locator('select[name="status"]').selectOption('required');
    await form.locator('select[name="wait"]').selectOption('30');
    await chooseCalendarSlot(form.locator('[data-slot-host]'));
    await form.locator('select[name="noticeChannel"]').selectOption('phone');
    await form.getByRole('button', { name: '儲存回診指示' }).click();
    await expect(form.locator('[data-follow-up-slot-note]')).toContainText(
      '還不確定'
    );
    await form.locator('select[name="wait"]').selectOption('90');
    await form.getByRole('button', { name: '儲存回診指示' }).click();
    await expect(page.locator('#status')).toContainText('回診已預約');
    const said = server.posted.filter((item) =>
      item.path.endsWith('/follow-up')
    );
    expect(said).toHaveLength(2);
    expect(said[1]!.body.dueDate >= taipeiDay(90)).toBe(true);
  });

  test('不確定有沒有約成時，選好的時段留著，重試送同一格', async ({ page }) => {
    const server = await serve(page, {
      rows: [visit('appointment_visit_one')],
      bookingFails: [{ status: 503, error: { code: 'SERVICE_UNAVAILABLE' } }]
    });
    await open(page);
    await page.getByRole('button', { name: '登錄回診' }).click();
    const form = decided(page, 'appointment_visit_one');
    await form.locator('select[name="status"]').selectOption('required');
    await chooseCalendarSlot(form.locator('[data-slot-host]'));
    await form.locator('select[name="noticeChannel"]').selectOption('phone');
    await form.getByRole('button', { name: '儲存回診指示' }).click();
    await expect(form.locator('[data-follow-up-slot-note]')).toContainText(
      '還不確定時段有沒有約成'
    );
    await expect(form.locator('[name="followUpSlotId"]')).toHaveValue(
      'slot_followup_open'
    );
    await form.getByRole('button', { name: '儲存回診指示' }).click();
    await expect(page.locator('#status')).toContainText('回診已預約');
    const sent = server.posted.filter((item) => item.path === '/v1/bookings');
    expect(sent.map((item) => item.body.slotId)).toEqual([
      'slot_followup_open',
      'slot_followup_open'
    ]);
    expect(sent[1]!.body.idempotencyKey).toBe(sent[0]!.body.idempotencyKey);
  });
});

test.describe('followup page: the doctor wants a follow-up, not booked yet', () => {
  const waiting = [
    visit('appointment_visit_two', {
      followUp: { decision: 'required', dueAt: null, current: true }
    })
  ];

  test('each row has call-off, adjust and book; adjust opens the form right on this page', async ({
    page
  }) => {
    await serve(page, { rows: waiting });
    await open(page);
    const item = page.locator(
      '[data-followup-pending-row="appointment_visit_two"]'
    );
    await expect(item).toContainText('合成客人看診');
    await expect(item).toContainText('醫師沒有指定日期');
    await expect(item.getByRole('button')).toHaveText([
      '不用回診',
      '調整',
      '約回診'
    ]);
    await item.getByRole('button', { name: '調整' }).click();
    await expect(
      page.locator('[data-follow-up-form="appointment_visit_two"]')
    ).toBeVisible();
    await expect(page.locator('#status')).toContainText('重新開啟回診指示');
  });

  test('adjusting keeps the day the doctor asked for unless it is changed', async ({
    page
  }) => {
    // 兩週後第一個有門診的日子。預設排班只開週三至週六（state-schema.js），
    // 照排班本身判斷，不寫死哪幾天休診：在週日至週二跑時曾挑到休診日而失敗。
    const openWeekdays = new Set(
      initialState().schedule.weeklyAvailability.map((entry) => entry.weekday)
    );
    const day = [14, 15, 16, 17, 18, 19, 20]
      .map((ahead) => taipeiDay(ahead))
      .find((date) =>
        openWeekdays.has(new Date(`${date}T00:00:00Z`).getUTCDay())
      )!;
    const server = await serve(page, {
      rows: [
        visit('appointment_visit_two', {
          followUp: {
            decision: 'required',
            dueAt: `${day}T07:15:00.000Z`,
            current: true
          }
        })
      ]
    });
    await open(page);
    await page
      .locator('[data-followup-pending-row="appointment_visit_two"]')
      .getByRole('button', { name: '調整' })
      .click();
    const form = page.locator('[data-follow-up-form="appointment_visit_two"]');
    await expect(form.locator('input[name="customDate"]')).toBeVisible();
    await expect(form.locator('input[name="customDate"]')).toHaveValue(day);
    await form.getByRole('button', { name: '儲存回診指示' }).click();
    await expect(page.locator('#status')).toContainText('回診指示已登錄');
    expect(server.posted[0].body).toMatchObject({
      decision: 'required',
      dueDate: day
    });
  });

  test('calling it off asks first, then records not required', async ({
    page
  }) => {
    const server = await serve(page, { rows: waiting });
    await open(page);
    const item = page.locator(
      '[data-followup-pending-row="appointment_visit_two"]'
    );
    await item.getByRole('button', { name: '不用回診' }).click();
    const dialog = page.locator('.confirm-dialog');
    await dialog.getByRole('button', { name: '返回' }).click();
    expect(server.posted).toHaveLength(0);
    await item.getByRole('button', { name: '不用回診' }).click();
    await dialog.getByRole('button', { name: '改為不用回診' }).click();
    await expect(page.locator('#status')).toContainText('已改為不用回診');
    expect(server.posted[0].body.decision).toBe('not_required');
  });

  test('book goes to the booking page for a follow-up', async ({ page }) => {
    await serve(page, { rows: waiting });
    await open(page);
    await page
      .locator('[data-followup-pending-row="appointment_visit_two"]')
      .getByRole('button', { name: '約回診' })
      .click();
    await expect(page.locator('#booking-section')).toBeVisible();
    await expect(
      page.locator('#booking-kind [value="follow_up"]')
    ).toBeChecked();
    await expect(page.locator('.booking-known')).toBeVisible();
    await expect(page.locator('#booking-patient')).toBeHidden();
  });
});

// #864 web-booking-modules-1：看診超過一週就不在預約清單裡，只剩「要聯絡的客人」這一列。
test.describe('followup page: booking from the call list', () => {
  const LONG_AGO: Contact = {
    ...contact('patient_c', {
      reason: 'follow_up_unbooked',
      appointmentId: 'appointment_eight_days_ago',
      serviceIds: ['service_snoring'],
      dueAt: hours(72),
      patient: { name: '林雅婷', phone: '0922333444' }
    }),
    target: { kind: 'follow_up', id: 'patient_c' }
  };

  for (const width of [320, 1280])
    test(`看診是 8 天前的客人，從清單直接約回診（${width}）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 800 });
      const server = await serve(page, { contacts: [LONG_AGO], rows: [] });
      await open(page);
      const customer = followRow(page, 'patient_c');
      await customer.getByRole('button', { name: '幫林雅婷約回診' }).click();
      await expect(page.locator('#booking-section')).toBeVisible();
      const known = page.locator('#booking-returning .booking-known');
      await expect(known).toContainText('林雅婷');
      await expect(known).toContainText('0922333444');
      await expect(known).toContainText('醫師希望');
      await expect(page.locator('#booking-patient')).toBeHidden();
      await expect(
        page.locator('#booking-items [data-booking-item="service_snoring"]')
      ).toBeChecked();
      await page.locator('#booking-notice-channel [value="phone"]').check();
      await chooseCalendarSlot(page.locator('#slots'));
      const reads = server.reads.contacts;
      await page.locator('#booking-form button[type="submit"]').click();
      await expect(page.locator('#booking-done')).toContainText(
        /約好了，.+林雅婷/
      );
      const sent = server.posted.filter((item) => item.path === '/v1/bookings');
      expect(sent).toHaveLength(1);
      expect(sent[0]!.body).toMatchObject({
        bookingKind: 'follow_up',
        onBehalfPatientId: 'patient_c',
        serviceId: 'service_snoring'
      });
      // 回到回診頁會重讀清單，不留著剛約好的客人。
      await showPanel(page, 'follow-up-section');
      await expect.poll(() => server.reads.contacts).toBeGreaterThan(reads);
    });

  test('建立預約還沒載好就離開：之後再打開，不會冒出那位客人', async ({
    page
  }) => {
    await serve(page, { contacts: [LONG_AGO], rows: [] });
    await open(page);
    const styles = /workbench-booking[^/]*\.css$/u;
    await page.route(styles, (route) => route.abort());
    await followRow(page, 'patient_c')
      .getByRole('button', { name: '幫林雅婷約回診' })
      .click();
    await expect(page.locator('#booking-loading')).toContainText('無法載入');
    await showPanel(page, 'overview');
    await page.unroute(styles);
    await showPanel(page, 'booking-section');
    await expect(page.locator('#booking-name')).toBeVisible();
    await expect(page.locator('#booking-loading')).toBeEmpty();
    await expect(page.locator('#booking-returning')).not.toContainText(
      '林雅婷'
    );
  });

  test('建立預約填到一半時先問；之後自己打開建立預約，不會又冒出那位客人', async ({
    page
  }) => {
    await serve(page, { contacts: [LONG_AGO], rows: [] });
    await open(page);
    await showPanel(page, 'booking-section');
    await page.locator('#booking-name').fill('王美玲');
    await showPanel(page, 'follow-up-section');
    await followRow(page, 'patient_c')
      .getByRole('button', { name: '幫林雅婷約回診' })
      .click();
    await page
      .getByRole('dialog')
      .getByRole('button', { name: '先不要' })
      .click();
    await expect(page.locator('#booking-name')).toHaveValue('王美玲');
    await showPanel(page, 'overview');
    await showPanel(page, 'booking-section');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.locator('#booking-name')).toHaveValue('王美玲');
  });
});

// 單 R4 第 1 項：伺服器平常只列最近 7 天，更早沒處理完的要找得到、也處理得完。
test.describe('visits older than a week that nobody finished', () => {
  const DAY = 24;
  const eightDaysAgo = (id: string, name: string, extra: Contact = {}) =>
    visit(id, {
      startsAt: hours(-8 * DAY),
      endsAt: hours(-8 * DAY + 0.5),
      patient: { name, phone: '0922333444' },
      ...extra
    });
  const card = (page: Page, id: string) =>
    page.locator(`#appointments [data-appointment-card="${id}"]`);
  const confirmDialog = (page: Page) =>
    page.locator(
      '.confirm-dialog button.button-primary, .confirm-dialog button.button-danger'
    );
  const decide = async (page: Page, id: string, status: string) => {
    await page
      .locator(`[data-followup-row="${id}"]`)
      .getByRole('button', { name: '登錄回診' })
      .click();
    const form = page.locator(`[data-follow-up-form="${id}"]`);
    await form.locator('select[name="status"]').selectOption(status);
    return form;
  };
  const refresh = async (page: Page) => {
    const listed = page.waitForResponse(/bookings\?range=upcoming/);
    await page.locator('#sync-refresh').click();
    await listed;
  };

  for (const width of [320, 1280])
    test(`逾時 8 天的預約：從清單過去標記爽約（${width}）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 800 });
      const server = await serve(page, {
        contacts: [
          contact('appointment_old', {
            reason: 'overdue',
            startsAt: hours(-8 * DAY),
            patient: { name: '林雅婷', phone: '0922333444' }
          })
        ],
        rows: [
          eightDaysAgo('appointment_old', '林雅婷', {
            status: 'confirmed',
            noteText: '合成備註：帶舊的片子',
            serviceIds: ['service_snoring', 'procedure_septum']
          })
        ]
      });
      await open(page);
      await row(page, 'appointment_old')
        .getByRole('button', { name: '去處理這一筆' })
        .click();
      // 過去之後那一筆自己打開，不用再按一次。
      const old = card(page, 'appointment_old');
      await expect(old).toHaveClass(/is-open/);
      // 卡片是完整的一筆：備註與項目都在，存檔不會把它們清掉。
      await expect(old).toContainText('止鼾');
      await expect(old).toContainText('鼻中膈彎曲');
      await expect(old.locator('[name="noteText"]')).toHaveValue(
        '合成備註：帶舊的片子'
      );
      await old.locator('[data-appointment-action="no_show"]').click();
      await confirmDialog(page).click();
      await expect(page.locator('#status')).toContainText('已標記爽約');
      expect(server.posted.map((item) => item.path)).toEqual([
        '/v1/bookings/appointment_old/no-show'
      ]);
      await refresh(page);
      await expect(old).toHaveCount(0);
    });

  test('逾時 8 天的預約：取消', async ({ page }) => {
    const server = await serve(page, {
      rows: [eightDaysAgo('appointment_old', '林雅婷', { status: 'confirmed' })]
    });
    await open(page);
    await showPanel(page, 'appointments-section');
    await showAllAppointments(page);
    await page.locator('#appointment-search').fill('林雅婷');
    const old = card(page, 'appointment_old');
    await openCard(old);
    await old.locator('[data-appointment-action="cancel"]').click();
    const panel = old.locator('[data-appointment-form="cancel"]');
    await chooseWho(panel);
    await panel.locator('button[type="submit"]').click();
    await expect(page.locator('#status')).toContainText('已取消');
    expect(server.posted.at(-1)!.path).toBe(
      '/v1/bookings/appointment_old/cancel'
    );
    await refresh(page);
    await expect(old).toHaveCount(0);
  });

  test('逾時 8 天的預約：到診、完成，再補登醫師指示，一路做得完', async ({
    page
  }) => {
    const server = await serve(page, {
      rows: [eightDaysAgo('appointment_old', '林雅婷', { status: 'confirmed' })]
    });
    await open(page);
    await showPanel(page, 'appointments-section');
    await showAllAppointments(page);
    await page.locator('#appointment-search').fill('林雅婷');
    await expect(page.locator('#appointment-result-summary')).toContainText(
      '一週前的只列還沒處理完的'
    );
    const old = card(page, 'appointment_old');
    await openCard(old);
    for (const action of ['arrive', 'complete']) {
      await old.locator(`[data-appointment-action="${action}"]`).click();
      await confirmDialog(page).click();
    }
    // 完成後到回診頁，登錄的表單已經打開；重新讀過也還在。
    await expect(page.locator('#follow-up-section')).toBeVisible();
    await refresh(page);
    const form = page.locator('[data-follow-up-form="appointment_old"]');
    await form.locator('select[name="status"]').selectOption('not_required');
    await form.getByRole('button', { name: '儲存回診指示' }).click();
    await expect(page.locator('#status')).toContainText('回診指示已登錄');
    expect(server.posted.map((item) => item.path.split('/').at(-1))).toEqual([
      'arrive',
      'complete',
      'follow-up'
    ]);
    await refresh(page);
    await expect(page.locator('[data-followup-row]')).toHaveCount(0);
  });

  for (const width of [320, 1280])
    test(`完成 8 天沒登錄指示的看診：補登並當場約回診（${width}）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 800 });
      const server = await serve(page, {
        rows: [eightDaysAgo('appointment_old', '林雅婷')]
      });
      await open(page);
      await expect(page.locator('#follow-up-summary')).toContainText(
        '沒登錄 1'
      );
      const form = await decide(page, 'appointment_old', 'required');
      await chooseCalendarSlot(form.locator('[data-slot-host]'));
      await form.locator('select[name="noticeChannel"]').selectOption('phone');
      await form.getByRole('button', { name: '儲存回診指示' }).click();
      await expect(page.locator('#status')).toContainText('回診已預約');
      expect(server.posted[0]).toMatchObject({
        path: '/v1/bookings/appointment_old/follow-up',
        body: { decision: 'required' }
      });
      expect(server.posted[1]).toMatchObject({
        path: '/v1/bookings',
        body: {
          bookingKind: 'follow_up',
          onBehalfPatientId: 'patient_appointment_old'
        }
      });
      await refresh(page);
      await expect(page.locator('[data-followup-row]')).toHaveCount(0);
    });

  // 登錄「要回診」還沒約時段的那一筆，不能一存就從工作臺消失。
  test('完成 8 天的看診登錄要回診、還沒約：留在「還沒約」，選錯了可以改', async ({
    page
  }) => {
    const server = await serve(page, {
      rows: [eightDaysAgo('appointment_old', '林雅婷')]
    });
    await open(page);
    const form = await decide(page, 'appointment_old', 'required');
    await form.getByRole('button', { name: '儲存回診指示' }).click();
    await expect(page.locator('#status')).toContainText('回診指示已登錄');
    await refresh(page);
    const waiting = page.locator(
      '[data-followup-pending-row="appointment_old"]'
    );
    await expect(waiting).toContainText('林雅婷');
    await expect(page.locator('#follow-up-summary')).toContainText('沒約 1');
    await expect(waiting.getByRole('button', { name: '調整' })).toBeVisible();
    await waiting.getByRole('button', { name: '不用回診' }).click();
    await confirmDialog(page).click();
    await expect(waiting).toHaveCount(0);
    await refresh(page);
    await expect(waiting).toHaveCount(0);
    expect(server.posted.map((item) => item.body.decision)).toEqual([
      'required',
      'not_required'
    ]);
  });

  test('太多沒列完、或這次沒讀到，畫面都會說，其他預約照樣看得到', async ({
    page
  }) => {
    const rows = [
      visit('appointment_recent', { status: 'confirmed', startsAt: hours(3) })
    ];
    const seed = {
      rows,
      backlog: { overdue: 'unread', undecided: 'more' }
    } as Parameters<typeof serve>[1];
    await serve(page, seed);
    await open(page);
    const list = page.locator('#follow-up-list');
    await expect(list).toContainText('太久以前的看診只找了一部分');
    await expect(list).not.toContainText('都登錄了');
    await showPanel(page, 'appointments-section');
    await showAllAppointments(page);
    await page.locator('#appointment-search').fill('合成客人');
    await expect(card(page, 'appointment_recent')).toBeVisible();
    await expect(page.locator('#appointment-result-summary')).toContainText(
      '更早還沒處理完的這次沒有讀到，請按「重新整理資料」'
    );
    // 件數少算了，提醒不能說沒有待處理的。
    await expect(page.locator('#notification-summary')).toContainText(
      '更早還沒處理完的這次沒有讀到，請按「重新整理資料」。'
    );
  });

  test('舊的那一筆這次沒讀到：按「去處理這一筆」不說它可能處理完了', async ({
    page
  }) => {
    await serve(page, {
      contacts: [
        contact('appointment_old', {
          reason: 'overdue',
          startsAt: hours(-8 * DAY),
          patient: { name: '林雅婷', phone: '0922333444' }
        })
      ],
      backlog: { overdue: 'unread' }
    });
    await open(page);
    await row(page, 'appointment_old')
      .getByRole('button', { name: '去處理這一筆' })
      .click();
    const status = page.locator('#status');
    await expect(status).toContainText('這次沒有讀到');
    await expect(status).not.toContainText('已經處理完');
  });
});
