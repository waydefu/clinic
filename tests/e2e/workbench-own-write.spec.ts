import type { Locator, Page, Request } from '@playwright/test';

import { contact, serve, visit } from './support/followup';
import { pressOn, watchClicks } from './support/press';
import { expect, test } from './support/test';
import { doubleText, settle } from './support/text-size';
import {
  chooseCalendarSlot,
  chooseWho,
  login,
  openCard,
  openCardMore,
  showAllAppointments,
  showPanel,
  waitForScrollIdle
} from './support/workbench';

// 自己存的結果回來時，手正按著旁邊的按鈕：按鈕不動、按中的還是原本那一顆，不說成「剛被別人
// 改過」，也不說「還有還沒存的內容」。工作臺每一種寫入都跑，「存檔的回應」和「之後的重讀」各
// 扣住一次，按著的時候才放行。姓名、電話、編號都是合成值。

const at = (day: number, time: string) =>
  new Date(`2030-10-${day}T${time}:00+08:00`).toISOString();
const row = (
  id: string,
  name: string,
  time: string,
  status: string,
  extra: Record<string, unknown> = {}
) =>
  visit(id, {
    status,
    startsAt: at(16, time),
    endsAt: at(16, `${time.slice(0, 3)}55`),
    patient: { name, phone: '0912345678' },
    ...extra
  });

/** 收得到每一種寫入的假伺服器：預約、名單、營業時間與公告。 */
async function start(page: Page) {
  await page.clock.setFixedTime(new Date('2030-10-16T14:00:00+08:00'));
  const served = await serve(page, {
    contacts: [
      contact('contact_one', {
        patient: { name: '歐陽志明宏達', phone: '0912000111' }
      }),
      contact('contact_two')
    ],
    rows: [
      row('appointment_a', '王美玲', '13:00', 'confirmed'),
      row('appointment_b', '陳志豪', '16:00', 'confirmed'),
      row('appointment_c', '林淑芬', '13:30', 'arrived'),
      row('appointment_d', '張雅婷', '11:00', 'completed'),
      row('appointment_e', '李俊傑', '10:00', 'no_show'),
      row('appointment_f', '黃怡君', '15:00', 'confirmed', {
        identityReviewRequired: true,
        patientFlagged: true,
        patientFlagReason: '合成提醒'
      })
    ]
  });
  // 名字長，存好那一句比「請稍候」多一行。
  served.roster[0]!.displayName = '合成諮詢師甲乙丙丁戊己庚辛';
  const announcement = {
    status: 'draft',
    title: '合成公告',
    body: '合成內容。',
    revision: 1
  };
  await page.route('**/v1/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    const body =
      method === 'GET'
        ? {}
        : (request.postDataJSON() as Record<string, unknown>);
    const json = (data: unknown) => route.fulfill({ json: data });
    if (path === '/v1/slots')
      return json({
        slots: ['initial', 'follow_up'].flatMap((kind) =>
          ['10:00', '10:30'].map((time) => ({
            slotId: `slot_${kind}_${time.replace(':', '')}`,
            kind,
            startsAt: at(18, time),
            available: true
          }))
        )
      });
    if (path === '/v1/announcement/draft') return json(announcement);
    // 刪除前會先問要怎麼確認身分；新模式、剛驗證過。
    if (path === '/v1/staff-step-up') return json({ mode: 'server' });
    if (path === '/v1/announcement')
      return json(Object.assign(announcement, body, { revision: 2 }));
    if (path === '/v1/schedule/publish')
      return json({
        publishedVersion: 2,
        publishedAt: at(16, '14:00'),
        schedule: body.schedule
      });
    if (path === '/v1/consultants' && method === 'POST') {
      const entry = {
        consultantId: 'consultant_new',
        displayName: body.displayName as string,
        active: true
      };
      served.roster.push(entry);
      return json(entry);
    }
    const named = /^\/v1\/consultants\/([^/]+)$/.exec(path);
    if (named !== null && body.displayName !== undefined) {
      const entry = served.roster.find(
        ({ consultantId }) => consultantId === named[1]
      )!;
      entry.displayName = body.displayName as string;
      return json(entry);
    }
    const step =
      /^\/v1\/bookings\/([^/]+)\/(complete-without-card|correct-no-show|delete|patient-flag|nhi-card|identity-review|consultant)$/.exec(
        path
      );
    if (step === null) return route.fallback();
    const one = served.rows.find((item) => item.appointmentId === step[1])!;
    if (step[2] === 'delete') {
      served.rows.splice(served.rows.indexOf(one), 1);
      return json({ appointmentId: step[1], deleted: true });
    }
    Object.assign(
      one,
      {
        'complete-without-card': { status: 'completed', nhiCardMissing: true },
        'correct-no-show': { status: body.restoreTo },
        'patient-flag': {
          patientFlagged: body.flagged,
          patientFlagReason: body.reason
        },
        'nhi-card': { nhiCardMissing: body.nhiCardMissing },
        'identity-review': { identityReviewRequired: false },
        consultant: {
          consultant:
            body.consultantId === null
              ? undefined
              : { consultantId: body.consultantId }
        }
      }[step[2]!]
    );
    return json({ ...one, ...body });
  });
  await login(page, 'admin', {
    fresh: true,
    path: '/staff?internalTestBooking=1'
  });
  // Chromium 會自己補捲動，iPhone 的 Safari 不會：關掉才量得出按鈕有沒有移走。
  // 合成的名單很短，捲到底時上面的東西收起來也看不出按鈕移動：下面加長，像真的一整天。
  await page.evaluate(() => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync('html, body { overflow-anchor: none !important; }');
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    document.body.style.setProperty('padding-bottom', '200vh');
  });
  return served;
}

type Phase = '存檔的回應' | '之後的重讀' | '伺服器拒絕的回應';
const REASON = '這筆資料剛改過。';
const REREAD = /\/v1\/(slots|contacts)$/;

/** 扣住寫入的回應（收下或拒絕），或扣住寫入之後的第一次重讀。 */
async function holdWrite(page: Page, phase: Phase) {
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  let wrote = false;
  let reached = false;
  // 只記開始數之後送出的：更早送出、這時才結束的那一個不算（用加減會變成負的）。
  const busy = new Set<Request>();
  page.on('request', (request) => {
    if (request.url().includes('/v1/')) busy.add(request);
  });
  for (const type of ['requestfinished', 'requestfailed'] as const)
    page.on(type, (request) => busy.delete(request));
  await page.route('**/v1/**', async (route) => {
    const read = route.request().method() === 'GET';
    const path = new URL(route.request().url()).pathname;
    if (phase === '之後的重讀' ? wrote && read && REREAD.test(path) : !read) {
      reached = true;
      await gate;
      if (phase === '伺服器拒絕的回應')
        return route.fulfill({
          status: 409,
          json: { error: { code: 'CONFLICT', message: REASON } }
        });
    }
    if (!read) wrote = true;
    return route.fallback();
  });
  return {
    reached: () => expect.poll(() => reached).toBe(true),
    open: release,
    /** 放行，等到該回來的都回來了、畫面也不再動。 */
    answer: async () => {
      release();
      await settle(page);
      await expect.poll(() => busy.size).toBe(0);
      await settle(page);
    }
  };
}

type Flow = {
  panel: string;
  /** 按下去就送出的最後一步。 */
  send: (page: Page) => Promise<void>;
  said: string | RegExp;
  /** 按著的那一顆；沒寫就是同一頁的 NEIGHBOUR。 */
  beside?: (page: Page, phase: Phase) => Locator;
  /** 結果寫在哪裡；沒寫就是最上面那一條。 */
  status?: string;
  /** 存好後會帶去登錄回診：頁面捲過去、焦點進到表單，才算停好。 */
  goesToForm?: boolean;
  /** 伺服器拒絕時，原因寫在哪裡；沒寫就是同一句。 */
  refused?: string;
  /** 伺服器拒絕時的整句；`REASON` 是伺服器說的原因。 */
  refusal?: string;
  /** 存好之後沒有重讀。 */
  noReread?: boolean;
};

const inList = (page: Page, id: string) =>
  page.locator(`#appointments [data-appointment-card="appointment_${id}"]`);
const confirmIn = (page: Page) =>
  page.locator('.confirm-dialog[open] .confirm-dialog-actions button').last();
const act =
  (id: string, action: string, pick?: (page: Page) => Promise<unknown>) =>
  async (page: Page) => {
    const card = inList(page, id);
    await openCard(card);
    if (action === 'delete') await openCardMore(card);
    await card.locator(`[data-appointment-action="${action}"]`).first().click();
    await pick?.(page);
    await confirmIn(page).click();
  };
const panel =
  (id: string, action: string, form: string, index = 1) =>
  async (page: Page) => {
    const card = inList(page, id);
    await openCard(card);
    await card.locator(`[data-appointment-action="${action}"]`).click();
    const box = card.locator(`[data-appointment-form="${form}"]`);
    if (form === 'cancel') await chooseWho(box);
    else if (form === 'flag') await box.locator('input').fill('合成提醒');
    else await box.locator('select').selectOption({ index });
    await box.locator('button[type="submit"]').click();
  };
const reason = (page: Page) =>
  page.locator('.confirm-dialog[open] select').selectOption({ index: 1 });

const NEIGHBOUR: Record<string, (page: Page) => Locator> = {
  // 電腦按清單上面的排序；手機按下一位，會換打開另一張卡片。
  'appointments-section': (page) =>
    page.viewportSize()!.width > 768
      ? page.locator('#appointment-sort-direction')
      : inList(page, 'b').locator('button[data-appointment-open]').first(),
  'follow-up-section': (page) =>
    page
      .locator('[data-contact-row*="contact_two"]')
      .locator('[data-contact-outcome="no_answer"]'),
  'accounts-section': (page) =>
    page.locator('[data-consultant-rename="consultant_beta"] input'),
  'booking-section': (page) => page.locator('#booking-leave'),
  'schedule-section': (page) =>
    page.locator('.weekday-picker .st-chip').first(),
  'communications-section': (page) => page.locator('#announcement-title')
};

const contactOne = (page: Page) =>
  page.locator('[data-contact-row*="contact_one"]');
const followUpForm = (page: Page) =>
  page.locator('[data-follow-up-form="appointment_d"]');

const FLOWS: Record<string, Flow> = {
  存備註: {
    panel: 'appointments-section',
    send: async (page) => {
      const card = inList(page, 'a');
      await openCard(card);
      await card.locator('.appt-note-input').fill('要輪椅');
      await card.locator('.notes-form button[type="submit"]').click();
    },
    said: '王美玲 10月16日（三）13:00 備註已更新。',
    refusal: `王美玲 10月16日（三）13:00 未更新備註：${REASON}`
  },
  到診: {
    panel: 'appointments-section',
    send: act('a', 'arrive'),
    said: '王美玲 10月16日（三）13:00 已記錄到診。',
    refusal: `王美玲 10月16日（三）13:00：${REASON}`
  },
  爽約: {
    panel: 'appointments-section',
    send: act('a', 'no_show'),
    said: '王美玲 10月16日（三）13:00 已標記爽約並釋放時段。',
    refusal: `王美玲 10月16日（三）13:00：${REASON}`
  },
  更正爽約: {
    panel: 'appointments-section',
    send: act('e', 'correct_no_show', async (page) => {
      const dialog = page.locator('.confirm-dialog[open]');
      await dialog.locator('select').selectOption('confirmed');
      await confirmIn(page).click();
      await expect(dialog).toContainText('更正理由');
      await reason(page);
    }),
    said: '李俊傑 10月16日（三）10:00 已從爽約改成已約，並留下操作紀錄。',
    refusal: `李俊傑 10月16日（三）10:00 沒有從爽約改成已約：${REASON}`
  },
  取消預約: {
    panel: 'appointments-section',
    send: panel('a', 'cancel', 'cancel'),
    said: /已取消/,
    refusal: `王美玲 10月16日（三）13:00 未取消：${REASON}`
  },
  改期: {
    panel: 'appointments-section',
    send: async (page) => {
      const card = inList(page, 'a');
      await openCard(card);
      await card.locator('[data-card-reschedule]').first().click();
      const form = card.locator('form[data-reschedule-form]');
      await chooseWho(form);
      await chooseCalendarSlot(form);
      await form.locator('button[type="submit"]').click();
    },
    said: '預約已改期',
    refusal: `王美玲 10月16日（三）13:00 未改期：${REASON}`
  },
  完成看診: {
    panel: 'appointments-section',
    send: act('c', 'complete'),
    goesToForm: true,
    said: '林淑芬 10月16日（三）13:30 看診已完成。',
    refusal: `林淑芬 10月16日（三）13:30：${REASON}`,
    // 存好會帶去回診頁登錄。
    beside: (page, phase) =>
      NEIGHBOUR[
        phase === '之後的重讀' ? 'follow-up-section' : 'appointments-section'
      ]!(page)
  },
  '完成看診（未帶卡）': {
    panel: 'appointments-section',
    send: act('c', 'complete_without_card'),
    goesToForm: true,
    said: '林淑芬 10月16日（三）13:30 看診已完成，並註記本次未帶健保卡。',
    refusal: `林淑芬 10月16日（三）13:30：${REASON}`,
    beside: (page, phase) =>
      NEIGHBOUR[
        phase === '之後的重讀' ? 'follow-up-section' : 'appointments-section'
      ]!(page)
  },
  補記未帶卡: {
    panel: 'appointments-section',
    send: async (page) => {
      const card = inList(page, 'd');
      await openCard(card);
      await card.locator('[data-appointment-action="nhi_card_set"]').click();
    },
    said: '已補記',
    refusal: `張雅婷 10月16日（三）11:00 未更新健保卡註記：${REASON}`
  },
  改回還沒到診: {
    panel: 'appointments-section',
    send: panel('c', 'revert_arrival', 'revert'),
    said: '已改回還沒到診。',
    refusal: `林淑芬 10月16日（三）13:30 沒有改回還沒到診：${REASON}`
  },
  加上注意: {
    panel: 'appointments-section',
    send: panel('a', 'flag_set', 'flag'),
    said: /注意/,
    refusal: `王美玲 10月16日（三）13:00 未加上注意標記：${REASON}`
  },
  解除注意: {
    panel: 'appointments-section',
    send: async (page) => {
      const card = inList(page, 'f');
      await openCard(card);
      await card.locator('[data-patient-flag="clear"]').click();
      await confirmIn(page).click();
    },
    said: '已解除',
    refusal: `黃怡君 未更新注意標記：${REASON}`
  },
  處理待櫃台確認: {
    panel: 'appointments-section',
    send: panel('f', 'identity_other', 'identity_other'),
    said: /黃怡君/,
    refusal:
      '黃怡君 10月16日（三）15:00 沒有拿掉「待櫃台確認」：可能已經有人處理過。如果「待櫃台確認」還在，請找主管。'
  },
  改諮詢師: {
    panel: 'appointments-section',
    send: async (page) => {
      await openCard(inList(page, 'a'));
      await inList(page, 'a')
        .locator('[data-consultant-select]')
        .selectOption('consultant_alpha');
    },
    said: '諮詢師已改為',
    refusal: `王美玲 10月16日（三）13:00 未儲存諮詢師：${REASON}`
  },
  刪除紀錄: {
    panel: 'appointments-section',
    send: act('e', 'delete', reason),
    said: '已刪除李俊傑 10月16日（三）10:00 的預約紀錄，時段空出來了。',
    refusal: `李俊傑 10月16日（三）10:00 未刪除：${REASON}`
  },
  一次取消兩筆: {
    panel: 'appointments-section',
    send: async (page) => {
      for (const id of ['a', 'b'])
        await inList(page, id)
          .locator('input[type="checkbox"]')
          .first()
          .check();
      await page.locator('#appointment-batch-cancel').click();
      await page
        .locator('#appointment-batch-who input[value="patient"]')
        .check();
      await page.locator('#appointment-batch-cancel').click();
      await confirmIn(page).click();
    },
    said: /2 筆/,
    // 手機上批次列會蓋住下面幾位，按上面那一位。
    beside: (page) =>
      page.viewportSize()!.width > 768
        ? page.locator('#appointment-sort-direction')
        : inList(page, 'c').locator('button[data-appointment-open]').first()
  },
  登錄不用回診: {
    panel: 'follow-up-section',
    send: async (page) => {
      await page.getByRole('button', { name: '登錄回診' }).first().click();
      const form = followUpForm(page);
      await form.locator('select[name="status"]').selectOption('not_required');
      await form.getByRole('button', { name: '儲存回診指示' }).click();
    },
    said: '張雅婷 10月16日（三）11:00 回診指示已登錄。',
    refusal: `張雅婷 10月16日（三）11:00：${REASON}`
  },
  登錄回診並約好: {
    panel: 'follow-up-section',
    send: async (page) => {
      await page.getByRole('button', { name: '登錄回診' }).first().click();
      const form = followUpForm(page);
      await form.locator('select[name="status"]').selectOption('required');
      await chooseCalendarSlot(form.locator('[data-slot-host]'));
      await form.locator('select[name="noticeChannel"]').selectOption('phone');
      await form.getByRole('button', { name: '儲存回診指示' }).click();
    },
    said: '張雅婷 回診指示已登錄，回診已預約：',
    refusal: `張雅婷 10月16日（三）11:00：${REASON}`
  },
  記下打電話的結果: {
    panel: 'follow-up-section',
    send: (page) =>
      contactOne(page).locator('[data-contact-outcome="reached"]').click(),
    said: '歐陽志明宏達：',
    refusal:
      '歐陽志明宏達 沒有記下：這一位剛被別人更新了，已重新讀取，請再看一下。'
  },
  '沒接，記下哪天再打': {
    panel: 'follow-up-section',
    send: async (page) => {
      await contactOne(page)
        .locator('[data-contact-outcome="no_answer"]')
        .click();
      const form = contactOne(page).locator('[data-contact-form]');
      await form.locator('input').fill('2030-10-20');
      await form.locator('[data-contact-send]').click();
    },
    said: '再打。',
    refusal:
      '歐陽志明宏達 沒有記下：這一位剛被別人更新了，已重新讀取，請再看一下。'
  },
  誰在追: {
    panel: 'follow-up-section',
    send: async (page) => {
      if (page.viewportSize()!.width <= 768)
        await contactOne(page).locator('[data-contact-more]').click();
      await contactOne(page)
        .locator('[data-contact-owner]')
        .selectOption('consultant_alpha');
    },
    said: '戊己庚辛追。',
    refusal:
      '歐陽志明宏達 沒有記下：這一位剛被別人更新了，已重新讀取，請再看一下。'
  },
  建立預約: {
    panel: 'booking-section',
    send: async (page) => {
      await page.locator('#booking-name').fill('合成新客');
      await page.locator('#booking-phone').fill('0912345679');
      await page.locator('#booking-birth-month').fill('05');
      await page.locator('#booking-birth-day').fill('20');
      await page.locator('#booking-nationality [value="domestic"]').check();
      await page
        .locator('#booking-notice-channel [value="front_desk"]')
        .check();
      await page.locator('#booking-kind [value="initial"]').check();
      await page.locator('#booking-items [data-booking-item]').first().check();
      await chooseCalendarSlot(page.locator('#slots'));
      await page.locator('#booking-form button[type="submit"]').click();
    },
    said: /約好/,
    status: 'body',
    refused: '#booking-form-status'
  },
  新增諮詢師: {
    panel: 'accounts-section',
    send: async (page) => {
      const form = page.locator('[data-consultant-add]');
      await form.locator('input').fill('合成諮詢師丙');
      await form.locator('button').click();
    },
    said: '已新增諮詢師'
  },
  諮詢師改名: {
    panel: 'accounts-section',
    send: async (page) => {
      const form = page.locator('[data-consultant-rename="consultant_alpha"]');
      await form.locator('input').fill('合成諮詢師丁');
      await form.locator('button').click();
    },
    said: '已更新諮詢師姓名'
  },
  停用諮詢師: {
    panel: 'accounts-section',
    send: async (page) => {
      await page.locator('[data-consultant-toggle="consultant_alpha"]').click();
      await confirmIn(page).click();
    },
    said: /已停用/
  },
  發布營業時間: {
    panel: 'schedule-section',
    send: async (page) => {
      await page.locator('#exception-date').fill('2030-12-31');
      await page.locator('#exception-kind').selectOption('closed');
      await page.locator('#date-exception-form button[type="submit"]').click();
      await page.locator('#publish-schedule').click();
      await confirmIn(page).click();
    },
    said: '營業時間已發布',
    status: '#schedule-toolbar-status',
    // 沒發布成的原因在發布列上，頂端那一份給報讀。
    refused: '#status'
  },
  存公告: {
    panel: 'communications-section',
    send: async (page) => {
      await expect(page.locator('#announcement-title')).toHaveValue('合成公告');
      await page.locator('#announcement-body').fill('合成內容二。');
      await page.locator('#announcement-form button[type="submit"]').click();
    },
    said: '公告已存成草稿',
    status: '#announcement-form-status',
    noReread: true
  }
};

/** 整頁都沒有這兩種誤報，也沒有跳出問「還沒存」的視窗。 */
async function noFalseAlarm(page: Page) {
  await expect(page.locator('.confirm-dialog[open]')).toHaveCount(0);
  const words = await page.locator('body').innerText();
  expect(words).not.toContain('被別人');
  expect(words).not.toContain('還沒存');
  expect(words).not.toContain('在收起來的時候改過');
}

// 文字放大兩倍只跑回診頁：結果那一句會多好幾行，整頁往下移。
const SIZES = [
  ['滑鼠', 1280, 900, 100],
  ['手指，click 晚 25ms 到', 390, 844, 100],
  ['手指，click 晚 25ms 到', 390, 844, 200]
] as const;

for (const [hand, width, height, percent] of SIZES)
  test.describe(`${hand}，${width}px，文字 ${percent}%`, () => {
    test.use({
      viewport: { width, height },
      ...(hand === '滑鼠' ? {} : { hasTouch: true, isMobile: true })
    });
    for (const [name, flow] of Object.entries(FLOWS))
      for (const phase of [
        '存檔的回應',
        '之後的重讀',
        '伺服器拒絕的回應'
      ] as const) {
        if (phase === '之後的重讀' && flow.noReread) continue;
        if (percent > 100 && flow.panel !== 'follow-up-section') continue;
        test(`${name}：${phase}回來時正按著旁邊的按鈕`, async ({ page }) => {
          const served = await start(page);
          const sentTo = new Set<string>();
          page.on('request', (request) => {
            const one = /\/v1\/bookings\/([^/]+)\//.exec(request.url());
            if (one && request.method() !== 'GET') sentTo.add(one[1]!);
          });
          if (percent > 100) await doubleText(page, percent);
          await showPanel(page, flow.panel);
          if (flow.panel === 'appointments-section')
            await showAllAppointments(page);
          const held = await holdWrite(page, phase);
          await flow.send(page);
          await held.reached();
          if (flow.goesToForm && phase === '之後的重讀')
            await expect(
              page.locator('.followup-form select').first()
            ).toBeFocused();
          await waitForScrollIdle(page);
          const beside = (flow.beside ?? NEIGHBOUR[flow.panel]!)(page, phase);
          const press = await pressOn(page, beside, hand);
          const clicks = await watchClicks(page, beside);
          const before = await beside.boundingBox();
          await press.down();
          await held.answer();
          expect(await beside.boundingBox()).toEqual(before);
          await press.up();
          expect(await clicks()).toEqual([true]);
          if (phase === '伺服器拒絕的回應') {
            await expect(
              page.locator(flow.refused ?? flow.status ?? '#status')
            ).toHaveAttribute('data-state', 'error');
            // 對一位客人做的沒做成，一定說得出是哪一位：新的寫入漏了也會紅在這裡。
            for (const id of sentTo)
              await expect(page.locator('#status')).toContainText(
                served.rows.find((item) => item.appointmentId === id)!.patient
                  .name
              );
            if (flow.refusal !== undefined)
              await expect(page.locator('#status')).toHaveText(flow.refusal);
            return;
          }
          await expect(page.locator(flow.status ?? '#status')).toContainText(
            flow.said
          );
          await noFalseAlarm(page);
        });
      }
  });

test('沒做成的那一句：沒有姓名的、隔年的也說得出是哪一筆；手機上不從日期中間斷行', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const served = await start(page);
  served.rows.push(
    row('appointment_x', '', '17:00', 'confirmed', { patient: undefined }),
    row('appointment_y', '歐陽志明', '17:00', 'confirmed', {
      startsAt: '2031-01-08T07:30:00.000Z',
      endsAt: '2031-01-08T08:00:00.000Z'
    })
  );
  await page.locator('#sync-refresh').click();
  await showPanel(page, 'appointments-section');
  await showAllAppointments(page);
  const held = await holdWrite(page, '伺服器拒絕的回應');
  held.open();
  for (const [id, who] of [
    ['x', '（未留姓名） 10月16日（三）17:00'],
    ['y', '歐陽志明 2031年1月8日（三）15:30']
  ] as const) {
    await panel(id, 'cancel', 'cancel')(page);
    await expect(page.locator('#status')).toHaveText(
      `${who} 未取消：${REASON}`
    );
    await inList(page, id).locator('[data-card-panel-close]:visible').click();
  }
  // 「1月8日（三）」在同一行。
  const parted = await page.locator('#status').evaluate((node) => {
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    const tops: number[] = [];
    while (walker.nextNode()) {
      const text = walker.currentNode as Text;
      for (let at = 0; at < text.data.length; at += 1) {
        const range = document.createRange();
        range.setStart(text, at);
        range.setEnd(text, at + 1);
        tops.push(Math.round(range.getBoundingClientRect().top));
      }
    }
    const from = node.textContent.indexOf('1月8日');
    return new Set(tops.slice(from, from + '1月8日（三）'.length)).size;
  });
  expect(parted).toBe(1);
});

// 審查 PR 1011 時重現的幾種：放開後換了一頁、換了一張卡片，自己存的不能變成「別人改的」。
test.describe('放開的那一下換了一頁或換了一張卡片', () => {
  test.use({ viewport: { width: 1280, height: 900 } });
  const today = (page: Page, id: string) =>
    page.locator(`#today-list [data-appointment-card="appointment_${id}"]`);

  test('今天按到診，按著「本週」時回來：切回今天，卡片不說被別人改過', async ({
    page
  }) => {
    await start(page);
    await showPanel(page, 'overview');
    const card = today(page, 'a');
    await openCard(card);
    const held = await holdWrite(page, '存檔的回應');
    await card.locator('[data-appointment-action="arrive"]').first().click();
    await confirmIn(page).click();
    await held.reached();
    const week = page.locator('[data-workspace-nav][href="#week-section"]');
    const press = await pressOn(page, week.locator('visible=true'), '滑鼠');
    await press.down();
    await held.answer();
    await press.up();
    await expect(page.locator('#week-section')).toBeVisible();
    await showPanel(page, 'overview');
    await expect(today(page, 'a')).toHaveClass(/is-open/);
    await expect(today(page, 'a')).toContainText('已到診');
    await noFalseAlarm(page);
  });

  test('今天存備註，按著下一位的名字時回來：直接換到下一位，不問還沒存', async ({
    page
  }) => {
    const served = await start(page);
    await showPanel(page, 'overview');
    const card = today(page, 'a');
    await openCard(card);
    const held = await holdWrite(page, '存檔的回應');
    await card.locator('.appt-note-input').fill('要輪椅');
    await card.locator('.notes-form button[type="submit"]').click();
    await held.reached();
    const next = today(page, 'b').locator('[data-appointment-open]').first();
    const press = await pressOn(page, next, '滑鼠');
    await press.down();
    await held.answer();
    await press.up();
    await expect(today(page, 'b')).toHaveClass(/is-open/);
    await noFalseAlarm(page);
    expect(served.posted.map(({ path }) => path.split('/').pop())).toEqual([
      'notes'
    ]);
  });

  for (const [name, flow] of [
    ['存備註', FLOWS['存備註']!],
    ['到診', FLOWS['到診']!]
  ] as const)
    test(`${name}：背景更新和自己存的在同一次放開時換上`, async ({ page }) => {
      await start(page);
      await showPanel(page, 'appointments-section');
      await showAllAppointments(page);
      // 背景更新先讀到一半；寫入收下以後重讀，讀到的已經含這一次。
      const held = await holdWrite(page, '存檔的回應');
      let reads = 0;
      let answer = () => {};
      const gate = new Promise<void>((resolve) => (answer = resolve));
      await page.route('**/v1/slots', async (route) => {
        reads += 1;
        await gate;
        return route.fallback();
      });
      await page.locator('#sync-refresh').dispatchEvent('click');
      await expect.poll(() => reads).toBe(1);
      await flow.send(page);
      await held.reached();
      const sort = page.locator('#appointment-sort-direction');
      const press = await pressOn(page, sort, '滑鼠');
      const before = await sort.boundingBox();
      await press.down();
      // 寫入的回應先到，背景那一次再讀完：兩個都在等同一次放開。
      const saved = page.waitForResponse(
        (response) => response.request().method() === 'POST'
      );
      held.open();
      await saved;
      await settle(page);
      answer();
      await expect.poll(() => reads).toBeGreaterThan(1);
      await held.answer();
      expect(await sort.boundingBox()).toEqual(before);
      await press.up();
      await expect(page.locator('#status')).toContainText(flow.said);
      await noFalseAlarm(page);
    });

  test('別人真的同時改了同一筆：照樣提醒', async ({ page }) => {
    const served = await start(page);
    await showPanel(page, 'appointments-section');
    await showAllAppointments(page);
    const card = inList(page, 'a');
    await openCard(card);
    served.rows.find((item) => item.appointmentId === 'appointment_a')!.status =
      'arrived';
    await page.locator('#sync-refresh').click();
    await expect(card).toContainText(
      '這筆預約剛被別人改過，已更新成最新的內容。'
    );
  });
});

// 打開才載入的頁面：檔案到的時候手正按著，也等放開才換上內容。
test.describe('頁面的檔案載完時正按著按鈕', () => {
  test.use({ viewport: { width: 1280, height: 900 } });
  for (const [name, id, file, shown] of [
    ['回診', 'follow-up-section', 'workbench-followup', '[data-contact-row]'],
    ['建立預約', 'booking-section', 'workbench-booking', '#booking-form'],
    [
      '營業時間',
      'schedule-section',
      'workbench-settings',
      '#date-exception-form'
    ],
    ['本週', 'week-section', 'workbench-week', '#week-view [data-week-event]']
  ] as const)
    test(`${name}：放開才換上內容，那一下照樣算數`, async ({ page }) => {
      // 先載好的不算：這幾頁第一次打開之前就把樣式扣住。
      let release = () => {};
      let asked = false;
      const gate = new Promise<void>((resolve) => (release = resolve));
      await page.route(`**/${file}*.css`, async (route) => {
        asked = true;
        await gate;
        return route.continue();
      });
      await start(page);
      await page.evaluate((hash) => (window.location.hash = hash), id);
      await expect.poll(() => asked).toBe(true);
      const button = page.locator('#sync-refresh');
      const press = await pressOn(page, button, '滑鼠');
      const clicks = await watchClicks(page, button);
      const before = await button.boundingBox();
      await expect(page.locator(shown).first()).toBeHidden();
      await press.down();
      const loaded = page.waitForResponse(`**/${file}*.css`);
      release();
      await loaded;
      await settle(page);
      await expect(page.locator(shown).first()).toBeHidden();
      expect(await button.boundingBox()).toEqual(before);
      await press.up();
      await expect(page.locator(shown).first()).toBeVisible();
      expect(await clicks()).toEqual([true]);
    });
});

// 「本週」載好時才寫上日期範圍，手機的標題列變高，下面的按鈕往下移。
test.describe('手機第一次打開「本週」：檔案載完時正按著標題列的按鈕', () => {
  test.use({ viewport: { width: 390, height: 844 } });
  const events = (page: Page) => page.locator('#week-view [data-week-event]');
  const failed = (page: Page) =>
    page.locator('#week-view').getByText('本週頁目前無法載入');

  /** 扣住樣式、打開「本週」、按住那一顆，檔案到了（或讀不到）再放開。 */
  async function hold(page: Page, target: Locator, broken = false) {
    let release = () => {};
    let asked = 0;
    const gate = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/workbench-week*.css', async (route) => {
      asked += 1;
      await gate;
      return broken && asked === 1 ? route.abort() : route.continue();
    });
    await start(page);
    await page.evaluate(() => (window.location.hash = 'week-section'));
    await expect.poll(() => asked).toBe(1);
    const press = await pressOn(page, target, '手指，click 晚 25ms 到');
    const clicks = await watchClicks(page, target);
    const before = await target.boundingBox();
    await press.down();
    const done = page.waitForEvent(
      broken ? 'requestfailed' : 'requestfinished',
      (request) => request.url().includes('/workbench-week')
    );
    release();
    await done;
    await settle(page);
    expect(await target.boundingBox()).toEqual(before);
    await expect(broken ? failed(page) : events(page).first()).toBeHidden();
    await press.up();
    expect(await clicks()).toEqual([true]);
  }

  test('建立預約', async ({ page }) => {
    await hold(page, page.locator('#week-section [data-booking-shortcut]'));
    await expect(page.locator('#booking-form')).toBeVisible();
  });

  test('下一週', async ({ page }) => {
    await hold(page, page.locator('#week-next'));
    await expect(page.locator('#week-range')).toHaveText('10月21日到10月27日');
  });

  test('下一週，樣式讀不到：放開才寫讀不到，重試後是下一週', async ({
    page
  }) => {
    await hold(page, page.locator('#week-next'), true);
    await expect(failed(page)).toBeVisible();
    await page
      .locator('#week-view')
      .getByRole('button', { name: '重試' })
      .click();
    await expect(page.locator('#week-range')).toHaveText('10月21日到10月27日');
  });

  test('還沒載好就按「下一週」：載好後是下一週', async ({ page }) => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/workbench-week*.css', async (route) => {
      await gate;
      return route.continue();
    });
    await start(page);
    await page.evaluate(() => (window.location.hash = 'week-section'));
    await page.locator('#week-next').click();
    release();
    await expect(page.locator('#week-range')).toHaveText('10月21日到10月27日');
  });
});

// 樣式檔一載到就會自己生效：今天頁與找預約的樣式登入後才載入，那時頁首的按鈕已經在畫面上。
test.describe('登入後樣式才載到，正按著已經在畫面上的按鈕', () => {
  for (const [panel, button, width, hand] of [
    ['overview', '#today-pick', 390, '手指，click 晚 25ms 到'],
    ['overview', '#today-pick', 1280, '滑鼠'],
    [
      'appointments-section',
      '#appointment-sort-direction',
      390,
      '手指，click 晚 25ms 到'
    ],
    ['appointments-section', '#appointment-sort-direction', 1280, '滑鼠']
  ] as const)
    test(`${panel}（${width}px）：放開才換上，那一下照樣算數`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 844 });
      let release = () => {};
      const gate = new Promise<void>((resolve) => (release = resolve));
      await page.route('**/workbench-daily*.css', async (route) => {
        await gate;
        return route.continue();
      });
      await start(page);
      await page.evaluate((hash) => (window.location.hash = hash), panel);
      const target = page.locator(button);
      // 已結束的幾位收在一行裡，本來就看不到。
      const rows = page
        .locator(`#${panel} [data-appointment-card]`)
        .filter({ visible: true });
      await expect(target).toBeVisible();
      const press = await pressOn(page, target, hand);
      const clicks = await watchClicks(page, target);
      const before = await target.boundingBox();
      await press.down();
      const done = page.waitForEvent('requestfinished', (request) =>
        request.url().includes('/workbench-daily')
      );
      release();
      await done;
      await settle(page);
      expect(await target.boundingBox()).toEqual(before);
      await expect(rows.first()).toBeHidden();
      await press.up();
      expect(await clicks()).toEqual([true]);
      await expect(rows.first()).toBeVisible();
      expect(await target.boundingBox()).not.toEqual(before);
    });
});

// 沒有人在等的樣式檔也一樣：晚到時會加上圖和留白，下面的按鈕往下移。
test.describe('畫好之後樣式才載到，正按著下面的按鈕', () => {
  /** 扣住這個樣式檔；回傳放行、等它載完。 */
  async function holdStyle(page: Page, file: string) {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    await page.route(`**/${file}*.css`, async (route) => {
      await gate;
      return route.continue();
    });
    return async () => {
      const done = page.waitForEvent('requestfinished', (request) =>
        request.url().includes(`/${file}`)
      );
      release();
      await done;
      await settle(page);
    };
  }

  for (const [width, hand] of [
    [390, '手指，click 晚 25ms 到'],
    [1280, '滑鼠']
  ] as const) {
    test.describe(`${width}px`, () => {
      test.use({ viewport: { width, height: 844 } });

      test('回診都追完了：「之後再打」那一顆不移走，那一下打開名單', async ({
        page
      }) => {
        await page.clock.setFixedTime(new Date(at(16, '14:00')));
        const arrive = await holdStyle(page, 'clear-banner');
        await serve(page, {
          contacts: [contact('contact_later', { nextCallOn: '2030-10-20' })]
        });
        await login(page, 'front', {
          fresh: true,
          path: '/staff?internalTestBooking=1'
        });
        await showPanel(page, 'follow-up-section');
        await expect(
          page.locator('#follow-up-summary [data-clear]')
        ).toBeVisible();
        const later = page.locator('[data-contact-later]');
        const button = later.locator('summary');
        const press = await pressOn(page, button, hand);
        const clicks = await watchClicks(page, button);
        const before = await button.boundingBox();
        await press.down();
        await arrive();
        expect(await button.boundingBox()).toEqual(before);
        await press.up();
        expect(await clicks()).toEqual([true]);
        await expect(later).toHaveAttribute('open', '');
        expect(await button.boundingBox()).not.toEqual(before);
      });
    });
  }
});

// 打開卡片前可能要等：第一次要下載程式，換到下一位要先問「收起來嗎」。等的時候清單重讀重畫，先前
// 那一列已經換掉：要打開的是現在畫面上的那一列。先後用路由固定。
test.describe('打開卡片要等的時候，清單重畫了', () => {
  const inToday = (page: Page, id: string) =>
    page.locator(`#today-list [data-appointment-card="appointment_${id}"]`);
  const byName = (card: Locator) =>
    card.locator('[data-appointment-open]').first().click();

  const WAYS: Record<
    string,
    {
      panel: string;
      go: (page: Page) => Promise<void>;
      card: (page: Page) => Locator;
    }
  > = {
    '「找預約」按時間': {
      panel: 'appointments-section',
      go: (page) => byName(inList(page, 'a')),
      card: (page) => inList(page, 'a')
    },
    '「今天」按時間': {
      panel: 'overview',
      go: (page) => byName(inToday(page, 'a')),
      card: (page) => inToday(page, 'a')
    },
    '「今天」按「下一位」': {
      panel: 'overview',
      go: (page) =>
        page.locator('#next-up [data-next-up-open]').first().click(),
      card: (page) => inToday(page, 'f')
    },
    '約好後按「看這一筆」': {
      panel: 'booking-section',
      go: async (page) => {
        await FLOWS['建立預約']!.send(page);
        await page.getByRole('button', { name: '看這一筆' }).click();
      },
      card: (page) => inList(page, 'new')
    }
  };

  for (const [width, height] of [
    [390, 844],
    [1280, 900]
  ] as const)
    for (const [name, way] of Object.entries(WAYS))
      test(`${name}（${width}px），檔案還在下載：打開的是現在畫面上那一列`, async ({
        page
      }) => {
        await page.setViewportSize({ width, height });
        let release = () => {};
        let asked = false;
        const gate = new Promise<void>((resolve) => (release = resolve));
        await page.route('**/appointment-card.*.js', async (route) => {
          asked = true;
          await gate;
          return route.continue();
        });
        const served = await start(page);
        // 約好的那一筆，之後重讀也讀得到。
        await page.route('**/v1/bookings', async (route) => {
          if (route.request().method() !== 'POST') return route.fallback();
          const booked = row(
            'appointment_new',
            '合成新客',
            '17:00',
            'confirmed'
          );
          served.rows.push(booked);
          return route.fulfill({ status: 201, json: booked });
        });
        await showPanel(page, way.panel);
        await way.go(page);
        await expect.poll(() => asked).toBe(true);
        const card = way.card(page);
        const old = (await card.elementHandle())!;
        await page.locator('#sync-refresh').dispatchEvent('click');
        await expect
          .poll(() => old.evaluate((node) => node.isConnected))
          .toBe(false);
        await expect(card).toBeVisible();
        await expect(card).not.toHaveClass(/is-open/);
        release();
        await expect(card).toHaveClass(/is-open/);
        await noFalseAlarm(page);
      });

  test('換到下一位，正在問「收起來嗎」：按「不存，收起來」，下一位照樣打開', async ({
    page
  }) => {
    await start(page);
    await showPanel(page, 'overview');
    // 上一筆的到診還在存；回來時會重畫清單。
    const held = await holdWrite(page, '存檔的回應');
    const saving = inToday(page, 'b');
    await openCard(saving);
    await saving.locator('[data-appointment-action="arrive"]').first().click();
    await confirmIn(page).click();
    await held.reached();
    await openCard(inToday(page, 'a'));
    await inToday(page, 'a').locator('.appt-note-input').fill('要輪椅');
    const next = inToday(page, 'c');
    const old = (await next.elementHandle())!;
    await byName(next);
    await expect(page.locator('.confirm-dialog[open]')).toBeVisible();
    await held.answer();
    expect(await old.evaluate((node) => node.isConnected)).toBe(false);
    await confirmIn(page).click();
    await expect(next).toHaveClass(/is-open/);
    await expect(inToday(page, 'a')).not.toHaveClass(/is-open/);
  });

  test('檔案還在下載時換到別頁：不會在新的一頁自己打開', async ({ page }) => {
    let release = () => {};
    let asked = false;
    const gate = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/appointment-card.*.js', async (route) => {
      asked = true;
      await gate;
      return route.continue();
    });
    await start(page);
    await showPanel(page, 'overview');
    await page.locator('#next-up [data-next-up-open]').first().click();
    await expect.poll(() => asked).toBe(true);
    await showPanel(page, 'appointments-section');
    await showAllAppointments(page);
    const done = page.waitForEvent('requestfinished', (request) =>
      request.url().includes('/appointment-card.')
    );
    release();
    await done;
    await settle(page);
    await expect(inList(page, 'f')).toBeVisible();
    await expect(page.locator('.appt-row.is-open')).toHaveCount(0);
  });

  // 三件事同時發生：登錄回診還在存、換頁打字後問「收起來嗎」、存檔的結果剛好回來重畫清單。
  for (const [name, phase, forms, said] of [
    ['收下', '存檔的回應', 0, '回診指示已登錄'],
    ['被拒絕', '伺服器拒絕的回應', 1, '這筆資料剛改過。']
  ] as const)
    test(`登錄回診還在存，換到今天正在問「收起來嗎」時${name}：下一位照樣打開，回診的表單${forms === 0 ? '收起來' : '和填的都還在'}`, async ({
      page
    }) => {
      await start(page);
      await showPanel(page, 'follow-up-section');
      await page.getByRole('button', { name: '登錄回診' }).first().click();
      const decision = followUpForm(page).locator('select[name="status"]');
      await decision.selectOption('not_required');
      const held = await holdWrite(page, phase);
      await followUpForm(page)
        .getByRole('button', { name: '儲存回診指示' })
        .click();
      await held.reached();
      await showPanel(page, 'overview');
      await openCard(inToday(page, 'a'));
      await inToday(page, 'a').locator('.appt-note-input').fill('要輪椅');
      await byName(inToday(page, 'b'));
      await expect(page.locator('.confirm-dialog[open]')).toBeVisible();
      await held.answer();
      await confirmIn(page).click();
      await expect(inToday(page, 'b')).toHaveClass(/is-open/);
      await expect(page.locator('#today-list .is-open')).toHaveCount(1);
      await expect(page.locator('#status')).toContainText(said);
      await showPanel(page, 'follow-up-section');
      await expect(followUpForm(page)).toHaveCount(forms);
      if (forms === 1) await expect(decision).toHaveValue('not_required');
    });
});
