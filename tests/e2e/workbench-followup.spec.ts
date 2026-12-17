import { expect, test, type Page } from '@playwright/test';

import { initialState } from '../../apps/web/public/modules/state-schema.js';
import { chooseCalendarSlot, login, showPanel } from './support/workbench';

// 回診頁：要聯絡的客人（CONTACT-TASKS-2026-12-17）、登錄回診、約回診。線上模式，伺服器用假的。

type Contact = Record<string, any>;
type Posted = { path: string; body: Record<string, any> };

const hours = (n: number) => new Date(Date.now() + n * 3_600_000).toISOString();
const taipeiDay = (offset = 0) =>
  new Date(Date.now() + offset * 86_400_000 + 8 * 3_600_000)
    .toISOString()
    .slice(0, 10);
const OPENED = '2026-12-17T02:00:00.000Z';

const ROSTER = [
  {
    consultantId: 'consultant_alpha',
    displayName: '合成諮詢師甲',
    active: true
  },
  { consultantId: 'consultant_beta', displayName: '合成諮詢師乙', active: true }
];

const contact = (id: string, extra: Contact = {}): Contact => ({
  target: { kind: 'appointment', id },
  appointmentId: id,
  reason: 'cancelled',
  revision: 0,
  status: 'cancelled',
  startsAt: '2026-12-19T03:00:00.000Z',
  previousStartsAt: '2026-12-18T06:00:00.000Z',
  patient: { name: `合成客人${id.slice(-1)}`, phone: '0912000111' },
  openedAt: OPENED,
  ...extra
});

const visit = (id: string, extra: Contact = {}) => ({
  appointmentId: id,
  status: 'completed',
  startsAt: hours(-30),
  endsAt: hours(-29.5),
  bookingKind: 'initial',
  slotId: `slot_${id}`,
  patientId: `patient_${id}`,
  serviceId: 'service_snoring',
  patient: { name: '合成客人看診', phone: '0912000222' },
  ...extra
});

type Seed = {
  contacts?: Contact[];
  rows?: Contact[];
  truncated?: boolean;
  /** 讀清單時的失敗：網路中斷，或這個角色不給看。 */
  contactsFail?: 'network' | 'denied';
  /** 這些列在第一次寫入前，先被「別人」改過一次。 */
  staleOnce?: string[];
  /** 這些轉交一定失敗。 */
  ownerFail?: string[];
};

async function serve(page: Page, seed: Seed = {}) {
  const contacts = structuredClone(seed.contacts ?? []);
  const rows = structuredClone(seed.rows ?? []);
  const stale = new Set(seed.staleOnce ?? []);
  const posted: Posted[] = [];
  const reads = { contacts: 0 };
  await page.route('**/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const method = route.request().method();
    const body =
      method === 'GET'
        ? {}
        : (route.request().postDataJSON() as Record<string, any>);
    const json = (data: unknown, status = 200) =>
      route.fulfill({ status, json: data });
    if (path === '/v1/slots')
      return json({
        slots: [
          {
            slotId: 'slot_followup_open',
            kind: 'follow_up',
            startsAt: hours(72),
            available: true
          }
        ]
      });
    if (path === '/v1/schedule')
      return json({
        publishedVersion: 1,
        publishedAt: '2030-01-01T00:00:00.000Z',
        schedule: initialState().schedule
      });
    if (path === '/v1/consultants') return json({ consultants: ROSTER });
    const roster = /^\/v1\/consultants\/([^/]+)$/.exec(path);
    if (roster !== null) {
      posted.push({ path, body });
      const entry = ROSTER.find((item) => item.consultantId === roster[1])!;
      return json({ ...entry, active: body.active });
    }
    if (path === '/v1/bookings' && method === 'GET')
      return json({
        appointments:
          new URL(route.request().url()).searchParams.get('range') === 'past'
            ? []
            : rows
      });
    if (path === '/v1/contacts') {
      reads.contacts += 1;
      if (seed.contactsFail === 'network') return route.abort();
      if (seed.contactsFail === 'denied')
        return json({ error: { code: 'AUTHORIZATION_DENIED' } }, 403);
      return json({ contacts, truncated: seed.truncated === true });
    }
    const write = /^\/v1\/contacts\/(outcome|owner)$/.exec(path);
    if (write !== null) {
      posted.push({ path, body });
      const row = contacts.find((item) => item.target.id === body.target.id)!;
      if (stale.delete(row.target.id)) {
        row.revision += 1;
        return json({ error: { code: 'CONFLICT' } }, 409);
      }
      if (
        body.expectedRevision !== row.revision ||
        (write[1] === 'owner' && seed.ownerFail?.includes(row.target.id))
      )
        return json({ error: { code: 'CONFLICT' } }, 409);
      row.revision += 1;
      if (write[1] === 'owner') {
        if (body.consultantId === null) delete row.consultant;
        else row.consultant = { consultantId: body.consultantId };
      } else if (body.outcome === 'reached')
        contacts.splice(contacts.indexOf(row), 1);
      else
        Object.assign(row, {
          lastOutcome: body.outcome,
          lastOutcomeAt: new Date().toISOString(),
          nextCallOn: body.nextCallOn
        });
      return json({ target: row.target, revision: row.revision, open: true });
    }
    const decision = /^\/v1\/bookings\/([^/]+)\/follow-up$/.exec(path);
    if (decision !== null) {
      posted.push({ path, body });
      const row = rows.find((item) => item.appointmentId === decision[1])!;
      row.followUp = { decision: body.decision, dueAt: null, current: true };
      return json({
        appointmentId: decision[1],
        decision: body.decision,
        dueAt: null
      });
    }
    if (path === '/v1/bookings' && method === 'POST') {
      posted.push({ path, body });
      return json(
        {
          appointmentId: 'appointment_followup_new',
          status: 'confirmed',
          startsAt: hours(72),
          endsAt: hours(72.5)
        },
        201
      );
    }
    return route.fulfill({
      status: 404,
      json: { error: { code: 'NOT_FOUND' } }
    });
  });
  return { contacts, rows, posted, reads };
}

async function open(page: Page, role: 'admin' | 'front' = 'front') {
  await login(page, role, {
    fresh: true,
    path: '/staff?internalTestBooking=1'
  });
  await showPanel(page, 'follow-up-section');
}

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
    await expect(first).toContainText('今天要打');
    await expect(first).toContainText('診所取消：12月18日（五）14:00');
    await expect(first).toContainText('上次：沒接');
    await expect(first.locator('a.followup-tel')).toHaveAttribute(
      'href',
      'tel:0912000111'
    );
    await expect(row(page, 'appointment_a')).toContainText(
      '診所改期：12月18日（五）14:00 改到 12月19日（六）11:00'
    );
    await expect(row(page, 'appointment_a')).toContainText('上次：還沒打過');
    await expect(
      row(page, 'appointment_a').locator('select[data-contact-owner]')
    ).toHaveValue('consultant_alpha');
    await expect(followRow(page, 'patient_c')).toContainText(
      '需要回診，還沒約'
    );
    // 之後再打：收起來，展開才看得到
    const later = page.locator('[data-contact-later]');
    await expect(later.locator('summary')).toHaveText('之後再打 1');
    await expect(row(page, 'appointment_e')).toBeHidden();
    await later.locator('summary').click();
    await expect(row(page, 'appointment_e')).toBeVisible();
    await expect(row(page, 'appointment_e')).toContainText('下次：');
    // 件數：還沒登錄 1、還沒約 1、要打電話 2（今天要打的與沒排日期的改期取消），側欄與這行同一個數字
    await expect(page.locator('#follow-up-summary')).toHaveText(
      '共 4 件要處理：還沒登錄 1，還沒約 1，要打電話 2。'
    );
    await expect(page.locator('#nav-follow-up-count')).toHaveText('4');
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
          startsAt: hours(-3),
          endsAt: hours(-2.5),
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
    await expect(overdue).toContainText('過了時間還沒處理');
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
      '之後再打 1'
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
    await page.evaluate(() =>
      window.dispatchEvent(new Event('contacts:changed'))
    );
    await page.evaluate(() =>
      document.dispatchEvent(new Event('visibilitychange'))
    );
    await page.waitForTimeout(300);
    await expect(input).toHaveValue(day);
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
      '時間還沒定'
    );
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
    await expect(page.locator('#status')).toContainText(
      '那天沒有門診，請改選別天。'
    );
    expect(server.posted).toHaveLength(0);
    await form.locator('select[name="wait"]').selectOption('14');
    await form.getByRole('button', { name: '儲存回診指示' }).click();
    await expect(page.locator('#status')).toContainText('回診指示已登錄');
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
    await expect(page.locator('#status')).toContainText('回診已預約');
    const booking = server.posted.find((item) => item.path === '/v1/bookings')!;
    expect(booking.body).toMatchObject({
      bookingKind: 'follow_up',
      noticeChannel: 'phone'
    });
  });
});
