import type { Page, Request, Route } from '@playwright/test';

import { contact, serve, visit } from './followup';
import { expect } from './test';
import {
  chooseCalendarSlot,
  chooseWho,
  login,
  openCard,
  openCardMore
} from './workbench';

// 從 workbench-own-write.spec.ts 改來：假伺服器先真的寫進去，再依設定把回答弄丟。
type Answer = {
  status: number;
  json: any;
  headers?: Record<string, string>;
  aborted?: boolean;
};
type Handler = (route: Route) => unknown;
const chains = new WeakMap<Page, Handler[]>();
export type Net = {
  /** 下一筆寫入：drop=寫好後斷線；502=寫好後代理回 502；503=寫好後 503；hold=寫好後一直不回。 */
  lose?: 'drop' | '502' | '503' | 'hold' | 'cut' | 'empty' | undefined;
  /** 只對這種路徑。 */
  only?: RegExp | undefined;
  /** 寫入掉了以後，讀取也都斷。 */
  dead: boolean;
  deadAfterLoss: boolean;
  sent: {
    path: string;
    method: string;
    key?: string;
    applied: boolean;
    body: any;
  }[];
  gets: string[];
};
export const nets = new WeakMap<Page, Net>();

function shim(real: Page): Page {
  const list: Handler[] = [];
  chains.set(real, list);
  return {
    route: (_: string, handler: Handler) => (
      list.unshift(handler),
      Promise.resolve()
    )
  } as unknown as Page;
}

async function ask(real: Page, request: Request): Promise<Answer> {
  for (const handler of chains.get(real)!) {
    let answer: Answer | undefined;
    let next = false;
    await handler({
      request: () => request,
      fulfill: ({ status = 200, json, headers }: any) => (
        (answer = { status, json, headers }),
        Promise.resolve()
      ),
      abort: () => (
        (answer = { status: 0, json: {}, aborted: true }),
        Promise.resolve()
      ),
      fallback: () => ((next = true), Promise.resolve())
    } as unknown as Route);
    if (!next) return answer!;
  }
  return { status: 404, json: { error: { code: 'NOT_FOUND' } } };
}

async function wire(real: Page) {
  const net: Net = { dead: false, deadAfterLoss: false, sent: [], gets: [] };
  nets.set(real, net);
  const replies = new Map<string, Answer>();
  await real.route('**/v1/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    if (net.dead) return route.abort('internetdisconnected');
    if (method === 'GET') {
      net.gets.push(path + url.search);
      const one = /^\/v1\/bookings\/([^/]+)$/.exec(path);
      if (one !== null) {
        const list = await ask(real, {
          ...proxy(request),
          url: () =>
            request.url().replace(path, '/v1/bookings') + '?range=upcoming'
        } as any);
        const found = list.json.appointments.find(
          (item: any) => item.appointmentId === one[1]
        );
        return route.fulfill(
          found
            ? { json: found }
            : { status: 404, json: { error: { code: 'NOT_FOUND' } } }
        );
      }
      const answer = await ask(real, request);
      return answer.aborted ? route.abort() : route.fulfill(answer);
    }
    const body = request.postDataJSON();
    const key = body?.idempotencyKey as string | undefined;
    const old = key === undefined ? undefined : replies.get(key);
    const answer = old ?? (await ask(real, request));
    if (key !== undefined && answer.status < 400) replies.set(key, answer);
    net.sent.push({
      path,
      method,
      ...(key ? { key } : {}),
      applied: old === undefined && answer.status < 400,
      body
    });
    if (
      net.lose !== undefined &&
      (net.only === undefined || net.only.test(path))
    ) {
      const how = net.lose;
      net.lose = undefined;
      if (net.deadAfterLoss) net.dead = true;
      if (how === 'drop') return route.abort('connectionreset');
      if (how === '502')
        return route.fulfill({
          status: 502,
          contentType: 'text/html',
          body: '<html>Bad Gateway</html>'
        });
      if (how === '503')
        return route.fulfill({
          status: 503,
          json: {
            error: {
              code: 'SERVICE_UNAVAILABLE',
              message: '服務暫時無法使用，請稍後再試。'
            }
          }
        });
      // 200，但內容斷在一半，或整個空白。
      if (how === 'cut')
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(answer.json).slice(0, 20)
        });
      if (how === 'empty')
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: ''
        });
      return; // hold：永遠不回
    }
    return route.fulfill(answer);
  });
}
const proxy = (request: Request) => ({
  method: () => request.method(),
  postDataJSON: () => request.postDataJSON()
});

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
export async function start(real: Page, role: 'admin' | 'front' = 'admin') {
  const page = shim(real);
  await real.clock.setFixedTime(new Date('2030-10-16T14:00:00+08:00'));
  const served = await serve(page, {
    contacts: [
      contact('contact_one', {
        patient: { name: '歐陽志明宏達', phone: '0912000111' }
      }),
      contact('contact_two'),
      contact('appointment_h', {
        target: { kind: 'follow_up', id: 'patient_h' },
        appointmentId: 'appointment_h',
        reason: 'follow_up_unbooked',
        startsAt: undefined,
        previousStartsAt: undefined,
        patient: { name: '周回診', phone: '0912000333' }
      })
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
      }),
      row('appointment_g', '吳健保', '10:30', 'completed', {
        nhiCardMissing: true,
        followUp: { decision: 'not_required', dueAt: null, current: true }
      }),
      row('appointment_h', '周回診', '10:45', 'completed', {
        patientId: 'patient_h',
        followUp: { decision: 'required', dueAt: null, current: true }
      }),
      row('appointment_i', '許逾時', '09:00', 'confirmed')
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
        consultantId: `consultant_new_${served.roster.length}`,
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
  // 讓假伺服器像真的：改期換時段、建立會多一筆、發布會換版本；要聯絡的客人跟著預約與回診變。
  let published: any;
  const openSlotList = ['initial', 'follow_up'].flatMap((kind) =>
    ['10:00', '10:30'].map((time) => ({
      slotId: `slot_${kind}_${time.replace(':', '')}`,
      kind,
      startsAt: at(18, time),
      available: true
    }))
  );
  const free = (slotId: string, available: boolean) => {
    const slot = openSlotList.find((item) => item.slotId === slotId);
    if (slot) slot.available = available;
  };
  let made = 0;
  await page.route('**/v1/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    const body = method === 'GET' ? {} : request.postDataJSON();
    if (path === '/v1/slots')
      return route.fulfill({ json: { slots: structuredClone(openSlotList) } });
    if (path === '/v1/schedule' && method === 'GET' && published)
      return route.fulfill({ json: published });
    if (path === '/v1/schedule/publish') {
      if (body.expectedVersion !== (published?.publishedVersion ?? 1))
        return route.fulfill({
          status: 409,
          json: {
            error: {
              code: 'CONFLICT',
              message: '營業時間已被其他主管發布新版本，請重新整理。'
            }
          }
        });
      published = {
        publishedVersion: body.expectedVersion + 1,
        publishedAt: at(16, '14:00'),
        schedule: body.schedule
      };
      return route.fulfill({ json: published });
    }
    if (path === '/v1/contacts' && method === 'GET') {
      // 和真伺服器一樣當場算：contact.repository.ts list()＝要打的＋要回診沒約的＋過了時間還沒處理的。
      const now = Date.parse('2030-10-16T14:00:00+08:00'); // 畫面的時鐘，不是測試機的
      const day = (ms: number) =>
        new Date(ms + 8 * 3_600_000).toISOString().slice(0, 10);
      const booked = (row: any) =>
        served.rows.some(
          (one) =>
            one.patientId === row.patientId &&
            one.status === 'confirmed' &&
            one !== row
        );
      const live = served.contacts.filter((item) => {
        const row = served.rows.find(
          (one) => one.appointmentId === item.appointmentId
        );
        if (row === undefined) return !/^appointment_/.test(item.appointmentId);
        if (item.target.kind === 'follow_up')
          return row.followUp?.decision === 'required' && !booked(row);
        return item.reason === 'cancelled'
          ? row.status === 'cancelled'
          : row.status === 'confirmed';
      });
      const listed = new Set(live.map((item) => item.appointmentId));
      for (const row of served.rows) {
        if (listed.has(row.appointmentId)) continue;
        if (
          row.status === 'completed' &&
          row.followUp?.decision === 'required' &&
          !booked(row)
        )
          live.push(
            contact(row.appointmentId, {
              target: { kind: 'follow_up', id: row.patientId },
              reason: 'follow_up_unbooked',
              startsAt: undefined,
              previousStartsAt: undefined,
              status: undefined,
              patient: row.patient
            })
          );
        const start = Date.parse(row.startsAt);
        if (
          (row.status === 'confirmed' && start < now) ||
          (row.status === 'arrived' && day(start) < day(now))
        )
          live.push(
            contact(row.appointmentId, {
              reason: 'overdue',
              status: row.status,
              startsAt: row.startsAt,
              previousStartsAt: undefined,
              openedAt: undefined,
              patient: row.patient
            })
          );
      }
      served.reads.contacts += 1;
      return route.fulfill({ json: { contacts: live, truncated: false } });
    }
    // 那一件已經結束：真的伺服器回衝突，不是當掉。
    if (
      /^\/v1\/contacts\/(outcome|owner)$/.test(path) &&
      !served.contacts.some((item) => item.target.id === body.target.id)
    )
      return route.fulfill({
        status: 409,
        json: {
          error: {
            code: 'CONFLICT',
            message: '資料狀態已變更，請重新整理後再試。'
          }
        }
      });
    const move = /^\/v1\/bookings\/([^/]+)\/reschedule$/.exec(path);
    if (move !== null) {
      const one = served.rows.find((item) => item.appointmentId === move[1])!;
      const slot = openSlotList.find(
        (item) => item.slotId === body.targetSlotId
      )!;
      if (!slot.available && one.slotId !== slot.slotId)
        return route.fulfill({
          status: 409,
          json: {
            error: {
              code: 'CONFLICT',
              reason: 'SLOT_TAKEN',
              message: '這個時段剛被預約走，請另選時段。'
            }
          }
        });
      free(one.slotId, true);
      free(slot.slotId, false);
      if (body.changeRequestedBy === 'clinic')
        served.contacts.push(
          contact(one.appointmentId, {
            appointmentId: one.appointmentId,
            reason: 'rescheduled',
            status: 'confirmed',
            previousStartsAt: one.startsAt,
            startsAt: slot.startsAt,
            patient: one.patient
          })
        );
      Object.assign(one, { slotId: slot.slotId, startsAt: slot.startsAt });
      served.posted.push({ path, body });
      return route.fulfill({ json: one });
    }
    const gone = /^\/v1\/bookings\/([^/]+)\/cancel$/.exec(path);
    if (gone !== null && body.changeRequestedBy === 'clinic') {
      const one = served.rows.find((item) => item.appointmentId === gone[1])!;
      served.contacts.push(
        contact(one.appointmentId, {
          appointmentId: one.appointmentId,
          reason: 'cancelled',
          status: 'cancelled',
          previousStartsAt: undefined,
          startsAt: one.startsAt,
          patient: one.patient
        })
      );
    }
    if (path === '/v1/bookings' && method === 'POST') {
      const slot = openSlotList.find((item) => item.slotId === body.slotId)!;
      if (!slot.available)
        return route.fulfill({
          status: 409,
          json: {
            error: {
              code: 'CONFLICT',
              reason: 'SLOT_TAKEN',
              message: '這個時段剛被預約走，請另選時段。'
            }
          }
        });
      free(slot.slotId, false);
      made += 1;
      const known = served.rows.find(
        (one) => one.patientId === body.onBehalfPatientId
      );
      const fresh = visit(`appointment_new_${made}`, {
        status: 'confirmed',
        startsAt: slot.startsAt,
        slotId: slot.slotId,
        bookingKind: body.bookingKind,
        ...(known
          ? { patientId: known.patientId, patient: known.patient }
          : { patient: { name: body.intake?.name, phone: body.intake?.phone } })
      });
      served.rows.push(fresh);
      return route.fulfill({
        status: 201,
        json: {
          appointmentId: fresh.appointmentId,
          status: 'confirmed',
          startsAt: slot.startsAt,
          endsAt: slot.startsAt
        }
      });
    }
    return route.fallback();
  });
  await wire(real);
  await login(real, role, {
    fresh: true,
    path: '/staff?internalTestBooking=1'
  });
  return served;
}

export type Flow = {
  panel: string;
  send: (page: Page) => Promise<void>;
  said: string | RegExp;
  status?: string;
  goesToForm?: boolean;
  refused?: string;
  noReread?: boolean;
};
export const inList = (page: Page, id: string) =>
  page.locator(`#appointments [data-appointment-card="appointment_${id}"]`);
export const confirmIn = (page: Page) =>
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

export const contactOne = (page: Page) =>
  page.locator('[data-contact-row*="contact_one"]');
const followUpForm = (page: Page) =>
  page.locator('[data-follow-up-form="appointment_d"]');

export const FLOWS: Record<string, Flow> = {
  存備註: {
    panel: 'appointments-section',
    send: async (page) => {
      const card = inList(page, 'a');
      await openCard(card);
      await card.locator('.appt-note-input').fill('要輪椅');
      await card.locator('.notes-form button[type="submit"]').click();
    },
    said: '備註已更新'
  },
  到診: {
    panel: 'appointments-section',
    send: act('a', 'arrive'),
    said: '已記錄到診'
  },
  爽約: {
    panel: 'appointments-section',
    send: act('a', 'no_show'),
    said: '已標記爽約'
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
    said: /已更正|已恢復/
  },
  取消預約: {
    panel: 'appointments-section',
    send: panel('a', 'cancel', 'cancel'),
    said: /已取消/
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
    said: '預約已改期'
  },
  完成看診: {
    panel: 'appointments-section',
    send: act('c', 'complete'),
    goesToForm: true,
    said: '看診已完成'
  },
  '完成看診（未帶卡）': {
    panel: 'appointments-section',
    send: act('c', 'complete_without_card'),
    goesToForm: true,
    said: '未帶健保卡'
  },
  補記未帶卡: {
    panel: 'appointments-section',
    send: async (page) => {
      const card = inList(page, 'd');
      await openCard(card);
      await card.locator('[data-appointment-action="nhi_card_set"]').click();
    },
    said: '已補記'
  },
  到診改回: {
    panel: 'appointments-section',
    send: panel('c', 'revert_arrival', 'revert'),
    said: '已改回已約'
  },
  加上注意: {
    panel: 'appointments-section',
    send: panel('a', 'flag_set', 'flag'),
    said: /注意/
  },
  解除注意: {
    panel: 'appointments-section',
    send: async (page) => {
      const card = inList(page, 'f');
      await openCard(card);
      await card.locator('[data-patient-flag="clear"]').click();
      await confirmIn(page).click();
    },
    said: '已解除'
  },
  處理待櫃台確認: {
    panel: 'appointments-section',
    send: panel('f', 'identity_other', 'identity_other'),
    said: /黃怡君/
  },
  改諮詢師: {
    panel: 'appointments-section',
    send: async (page) => {
      await openCard(inList(page, 'a'));
      await inList(page, 'a')
        .locator('[data-consultant-select]')
        .selectOption('consultant_alpha');
    },
    said: '諮詢師已改為'
  },
  刪除紀錄: {
    panel: 'appointments-section',
    send: act('e', 'delete', reason),
    said: /已刪除/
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
    said: /2 筆/
  },
  登錄不用回診: {
    panel: 'follow-up-section',
    send: async (page) => {
      await page.getByRole('button', { name: '登錄回診' }).first().click();
      const form = followUpForm(page);
      await form.locator('select[name="status"]').selectOption('not_required');
      await form.getByRole('button', { name: '儲存回診指示' }).click();
    },
    said: '回診指示已登錄'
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
    said: '回診已預約'
  },
  記下打電話的結果: {
    panel: 'follow-up-section',
    send: (page) =>
      contactOne(page).locator('[data-contact-outcome="reached"]').click(),
    said: '歐陽志明宏達：'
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
    said: '再打。'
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
    said: '戊己庚辛追。'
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
    status: '#schedule-toolbar-status'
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

export const MORE: Record<string, Flow> = {
  診所要取消: {
    panel: 'appointments-section',
    send: async (page) => {
      const card = inList(page, 'b');
      await openCard(card);
      await card.locator('[data-appointment-action="cancel"]').click();
      const box = card.locator('[data-appointment-form="cancel"]');
      await chooseWho(box, 'clinic');
      await box.locator('button[type="submit"]').click();
    },
    said: /已取消/
  },
  診所要改期: {
    panel: 'appointments-section',
    send: async (page) => {
      const card = inList(page, 'b');
      await openCard(card);
      await card.locator('[data-card-reschedule]').first().click();
      const form = card.locator('form[data-reschedule-form]');
      await chooseWho(form, 'clinic');
      await chooseCalendarSlot(form);
      await form.locator('button[type="submit"]').click();
    },
    said: '預約已改期'
  },
  一次標兩筆爽約: {
    panel: 'appointments-section',
    send: async (page) => {
      for (const id of ['a', 'i'])
        await inList(page, id)
          .locator('input[type="checkbox"]')
          .first()
          .check();
      await page.locator('#appointment-batch-no-show').click();
      await confirmIn(page).click();
    },
    said: /2 筆/
  },
  拿掉未帶卡: {
    panel: 'appointments-section',
    send: async (page) => {
      const card = inList(page, 'g');
      await openCard(card);
      await card.locator('[data-appointment-action="nhi_card_clear"]').click();
    },
    said: '已拿掉'
  },
  '登錄要回診，先不約': {
    panel: 'follow-up-section',
    send: async (page) => {
      await page.getByRole('button', { name: '登錄回診' }).first().click();
      const form = followUpForm(page);
      await form.locator('select[name="status"]').selectOption('required');
      await form.getByRole('button', { name: '儲存回診指示' }).click();
    },
    said: '回診指示已登錄'
  },
  改為不用回診: {
    panel: 'follow-up-section',
    send: async (page) => {
      await page.locator('[data-follow-up-cancel="appointment_h"]').click();
      await confirmIn(page).click();
    },
    said: '已改為不用回診'
  },
  不要再聯絡: {
    panel: 'follow-up-section',
    send: async (page) => {
      await contactOne(page)
        .locator('[data-contact-outcome="do_not_contact"]')
        .click();
      await confirmIn(page).click();
    },
    said: '不要再聯絡'
  },
  處理待櫃台確認_舊資料已刪除: {
    panel: 'appointments-section',
    send: panel('f', 'identity_deleted', 'identity_deleted'),
    said: /黃怡君/
  }
};
