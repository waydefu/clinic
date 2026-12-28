import type { Page } from '@playwright/test';

import {
  initialState,
  storageKey
} from '../../apps/web/public/modules/state-schema.js';
import { said } from './support/followup';
import { expect, test } from './support/test';
import {
  chooseNationality,
  fillBirthDate,
  lookupAgain,
  pickRescheduleSlot,
  rescheduleDone,
  rescheduleTargets,
  styled
} from './support/patient';
import { pulledDown } from './support/line-breaks';
import { doubleText } from './support/text-size';
import {
  clickDelete,
  chooseCalendarSlot,
  chooseWho,
  openCard,
  login,
  openBooked,
  showPanel,
  setWorkbenchTime,
  showAllAppointments,
  suppressDailyNotice,
  waitForScrollIdle
} from './support/workbench';

type ListedSlot = {
  slotId: string;
  kind: string;
  startsAt: string;
  available: boolean;
};

type ContractBooking = {
  appointmentId: string;
  status:
    | 'confirmed'
    | 'arrived'
    | 'cancelled'
    | 'completed'
    | 'no_show'
    | 'cancellation_requested';
  startsAt: string;
  endsAt?: string;
  bookingKind?: 'initial' | 'follow_up';
  slotId?: string;
  patientId?: string;
  followUp?: {
    decision: 'required' | 'not_required';
    dueAt: string | null;
    current?: boolean;
    scheduledAppointmentId?: string;
  };
  patientNote?: string;
  identityReviewRequired?: boolean;
};

type CreateStub = 'closed' | ContractBooking;
type MutationStub =
  | 'closed'
  | ContractBooking
  | {
      appointmentId: string;
      decision: 'required' | 'not_required';
      dueAt: string | null;
    }
  | {
      appointmentId: string;
      deleted: true;
      auditEventId: string;
    }
  | {
      appointmentId: string;
      noteTags: string[];
      noteText: string;
    };
type MutationKind =
  | 'cancel'
  | 'reschedule'
  | 'arrive'
  | 'complete'
  | 'noShow'
  | 'followUp'
  | 'notes'
  | 'completeWithoutCard'
  | 'delete';

type CapturedPost = {
  path?: string;
  body?: Record<string, unknown>;
  headers?: Record<string, string>;
};

type StateReadName = 'slots' | 'schedule' | 'bookings';
type StateReadFailure = 401 | 403 | 503 | 'network';
type PublishStub =
  | 'closed'
  | {
      publishedVersion: number;
      publishedAt: string;
      schedule: Record<string, unknown>;
    };

type ReturnLookupStub =
  | {
      outcome: 'schedule';
      sessionId: string;
      maskedName?: string;
      followUpDueAt?: string;
    }
  | {
      outcome: 'existing';
      sessionId: string;
      maskedName?: string;
      appointmentId: string;
      startsAt: string;
    };

const MUTATION_ROUTES: Array<{ kind: MutationKind; pattern: RegExp }> = [
  { kind: 'cancel', pattern: /^\/v1\/bookings\/[^/]+\/cancel$/ },
  { kind: 'reschedule', pattern: /^\/v1\/bookings\/[^/]+\/reschedule$/ },
  { kind: 'arrive', pattern: /^\/v1\/bookings\/[^/]+\/arrive$/ },
  { kind: 'complete', pattern: /^\/v1\/bookings\/[^/]+\/complete$/ },
  { kind: 'noShow', pattern: /^\/v1\/bookings\/[^/]+\/no-show$/ },
  { kind: 'followUp', pattern: /^\/v1\/bookings\/[^/]+\/follow-up$/ },
  { kind: 'notes', pattern: /^\/v1\/bookings\/[^/]+\/notes$/ },
  {
    kind: 'completeWithoutCard',
    pattern: /^\/v1\/bookings\/[^/]+\/complete-without-card$/
  },
  { kind: 'delete', pattern: /^\/v1\/bookings\/[^/]+\/delete$/ }
];

/** Isolated-test `/v1` is fail-closed on the packed dist server. Tests stub it. */
async function stubV1(
  page: Page,
  occupancy: 'closed' | { slots: ListedSlot[] },
  create: CreateStub = 'closed',
  mutations: Partial<Record<MutationKind, MutationStub>> = {},
  extras: {
    getBooking?: ContractBooking;
    /** Staff clinic list (`GET /v1/bookings`); a function so a test can echo what was posted. */
    listBookings?: () => ContractBooking[];
    publish?: PublishStub;
    returnLookup?: ReturnLookupStub;
    readFailures?: Partial<Record<StateReadName, StateReadFailure>>;
    /** 刪除前網頁會先問要怎麼確認身分（GET /v1/staff-step-up）；null 是查不到。 */
    stepUpMode?: 'firebase' | 'server' | null;
  } = {}
): Promise<{
  body?: Record<string, unknown>;
  createHeaders?: Record<string, string>;
  arrive: CapturedPost;
  cancel: CapturedPost;
  reschedule: CapturedPost;
  complete: CapturedPost;
  noShow: CapturedPost;
  followUp: CapturedPost;
  notes: CapturedPost;
  completeWithoutCard: CapturedPost;
  delete: CapturedPost;
  query: CapturedPost;
  publish: CapturedPost;
  returnLookup: CapturedPost;
}> {
  const posted: {
    body?: Record<string, unknown>;
    createHeaders?: Record<string, string>;
    arrive: CapturedPost;
    cancel: CapturedPost;
    reschedule: CapturedPost;
    complete: CapturedPost;
    noShow: CapturedPost;
    followUp: CapturedPost;
    notes: CapturedPost;
    completeWithoutCard: CapturedPost;
    delete: CapturedPost;
    query: CapturedPost;
    publish: CapturedPost;
    returnLookup: CapturedPost;
  } = {
    arrive: {},
    cancel: {},
    reschedule: {},
    complete: {},
    noShow: {},
    followUp: {},
    notes: {},
    completeWithoutCard: {},
    delete: {},
    query: {},
    publish: {},
    returnLookup: {}
  };
  const failedReads = new Map<StateReadName, number>();
  // 工作臺現在會在寫入後與定期重讀清單：假伺服器要記得自己建過、改過的預約，
  // 否則重讀會把剛建立的預約抹掉。
  const server: Array<Record<string, unknown> & { appointmentId: string }> = [];
  await page.route('**/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const method = route.request().method();
    const verifiedPatient =
      extras.returnLookup !== undefined &&
      route.request().headers()['x-return-session'] ===
        extras.returnLookup.sessionId;
    const patientPage = new URL(page.url()).pathname === '/booking';
    const denyUnverified = () =>
      route.fulfill({
        status: 401,
        json: { error: { code: 'UNAUTHENTICATED' } }
      });
    // The workbench reads the past week and the unfinished older visits as
    // separate lists; the stub keeps the rows and the injected failures on the
    // upcoming one.
    const olderRange = ['past', 'overdue', 'undecided'].includes(
      new URL(route.request().url()).searchParams.get('range') ?? ''
    );
    const readName: StateReadName | undefined =
      path === '/v1/slots'
        ? 'slots'
        : path === '/v1/schedule'
          ? 'schedule'
          : path === '/v1/bookings' && method === 'GET' && !olderRange
            ? 'bookings'
            : undefined;
    const readFailure =
      readName === undefined ? undefined : extras.readFailures?.[readName];
    if (
      method === 'GET' &&
      readName !== undefined &&
      readFailure !== undefined &&
      (failedReads.get(readName) ?? 0) < (readFailure === 503 ? 2 : 1)
    ) {
      // Only HTTP 503 is auto-retryable; a raw network error needs manual retry.
      failedReads.set(readName, (failedReads.get(readName) ?? 0) + 1);
      if (readFailure === 'network') {
        await route.abort();
        return;
      }
      const code =
        readFailure === 401
          ? 'UNAUTHENTICATED'
          : readFailure === 403
            ? 'FORBIDDEN'
            : 'SERVICE_UNAVAILABLE';
      await route.fulfill({
        status: readFailure,
        json: { error: { code, message: 'synthetic read failure' } }
      });
      return;
    }
    if (path === '/v1/slots' && method === 'GET' && occupancy !== 'closed') {
      await route.fulfill({ json: occupancy });
      return;
    }
    if (path === '/v1/schedule' && method === 'GET') {
      await route.fulfill({
        json: {
          publishedVersion: 1,
          publishedAt: '2030-01-01T00:00:00.000Z',
          schedule: initialState().schedule
        }
      });
      return;
    }
    if (path === '/v1/bookings' && method === 'GET') {
      await route.fulfill({
        json: {
          appointments: olderRange ? [] : (extras.listBookings?.() ?? server)
        }
      });
      return;
    }
    if (
      path === '/v1/staff-step-up' &&
      mutations.delete !== undefined &&
      extras.stepUpMode !== null
    ) {
      await route.fulfill({
        json: {
          mode: extras.stepUpMode ?? 'server',
          enrolled: true,
          verifiedUntil: null
        }
      });
      return;
    }
    if (path === '/v1/bookings' && method === 'POST') {
      posted.body = route.request().postDataJSON() as Record<string, unknown>;
      posted.createHeaders = route.request().headers();
      if (create === 'closed') {
        await route.fulfill({
          status: 503,
          json: { error: { code: 'SERVICE_UNAVAILABLE' } }
        });
        return;
      }
      const sent = posted.body ?? {};
      if (patientPage && sent.bookingKind === 'follow_up' && !verifiedPatient) {
        await denyUnverified();
        return;
      }
      const intake = sent.intake as
        { name?: string; phone?: string } | undefined;
      server.push({
        appointmentId: create.appointmentId,
        slotId: sent.slotId,
        startsAt: create.startsAt,
        bookingKind: sent.bookingKind ?? 'initial',
        status: create.status,
        patientId: sent.onBehalfPatientId ?? 'patient_api_001',
        ...(intake?.name === undefined
          ? {}
          : { patient: { name: intake.name, phone: intake.phone } })
      });
      await route.fulfill({ status: 201, json: create });
      return;
    }
    if (
      path === '/v1/return-lookup' &&
      method === 'POST' &&
      extras.returnLookup !== undefined
    ) {
      posted.returnLookup = {
        path,
        body: route.request().postDataJSON() as Record<string, unknown>
      };
      await route.fulfill({
        status: 200,
        json: { ...extras.returnLookup, expiresAt: upcomingIso(0.25) }
      });
      return;
    }
    if (method === 'POST') {
      const matched = MUTATION_ROUTES.find(
        (spec) => spec.pattern.test(path) && mutations[spec.kind] !== undefined
      );
      if (matched !== undefined) {
        posted[matched.kind] = {
          path,
          body: route.request().postDataJSON() as Record<string, unknown>,
          headers: route.request().headers()
        };
        if (patientPage && !verifiedPatient) {
          await denyUnverified();
          return;
        }
        const stub = mutations[matched.kind];
        if (stub === 'closed') {
          await route.fulfill({
            status: 503,
            json: { error: { code: 'SERVICE_UNAVAILABLE' } }
          });
          return;
        }
        const row = server.find((item) => path.includes(item.appointmentId));
        const body = posted[matched.kind].body ?? {};
        const detail = stub as Record<string, unknown>;
        const effects: Partial<Record<MutationKind, Record<string, unknown>>> =
          {
            arrive: { status: 'arrived' },
            complete: { status: 'completed' },
            noShow: { status: 'no_show' },
            cancel: { status: 'cancelled' },
            completeWithoutCard: { status: 'completed', nhiCardMissing: true },
            notes: { noteTags: detail.noteTags, noteText: detail.noteText },
            followUp: {
              followUp: {
                decision: detail.decision,
                dueAt: detail.dueAt ?? null,
                current: detail.decision === 'required'
              }
            },
            reschedule: { startsAt: detail.startsAt, slotId: body.targetSlotId }
          };
        if (row !== undefined) Object.assign(row, effects[matched.kind]);
        if (matched.kind === 'delete' && row !== undefined)
          server.splice(server.indexOf(row), 1);
        await route.fulfill({ status: 200, json: stub });
        return;
      }
    }
    const query = /^\/v1\/bookings\/[^/]+$/.exec(path);
    if (method === 'GET' && query !== null && extras.getBooking !== undefined) {
      posted.query = { path };
      if (patientPage && !verifiedPatient) {
        await denyUnverified();
        return;
      }
      await route.fulfill({ json: extras.getBooking });
      return;
    }
    if (
      path === '/v1/schedule/publish' &&
      method === 'POST' &&
      extras.publish !== undefined
    ) {
      posted.publish = {
        path,
        body: route.request().postDataJSON() as Record<string, unknown>
      };
      if (extras.publish === 'closed') {
        await route.fulfill({
          status: 503,
          json: { error: { code: 'SERVICE_UNAVAILABLE' } }
        });
        return;
      }
      await route.fulfill({ status: 200, json: extras.publish });
      return;
    }
    await route.fulfill({
      status: 404,
      json: { error: { code: 'NOT_FOUND' } }
    });
  });
  return posted;
}

async function fillPatientCreateForm(page: Page): Promise<void> {
  await page.locator('#patient-name').fill('測試患者甲');
  await page.locator('#patient-phone').fill('0912345678');
  await fillBirthDate(page, { month: '05', day: '20' });
  await chooseNationality(page);
  await page.locator('#synthetic-confirmation').check();
}

async function openPatientSlotStep(page: Page): Promise<void> {
  await page.locator('[data-booking-type="initial"]').click();
  await page.locator('#patient-services [data-service]').first().click();
  await expect(page.locator('[data-booking-step="2"]')).toBeVisible();
}

async function createOptInBooking(page: Page, slotId: string): Promise<void> {
  await page.goto('/booking?internalTestBooking=1');
  await page.evaluate(() => window.localStorage.clear());
  await page.reload();
  await openPatientSlotStep(page);
  await page.locator(`[data-patient-slot="${slotId}"]`).click();
  await fillPatientCreateForm(page);
  await page.locator('#confirm-patient-booking').click();
  await expect(page.locator('#booking-result')).toContainText(
    /\d{4}年\d{1,2}月\d{1,2}日/
  );
}

async function verifyReturnPatient(page: Page): Promise<void> {
  await page.locator('#booking-management-open').click();
  await page.locator('#booking-lookup-phone').fill('0912000001');
  await page.locator('#booking-lookup-birth-month').fill('01');
  await page.locator('#booking-lookup-birth-day').fill('15');
  await page.locator('#booking-lookup-form button[type="submit"]').click();
}

/** 查到回診指示後還要按一次「預約回診時段」，才會關框進選時段。 */
async function startVerifiedReturnBooking(page: Page): Promise<void> {
  await verifyReturnPatient(page);
  await page.locator('[data-return-book]').click();
  await expect(page.locator('#booking-management-dialog')).toBeHidden();
}

async function createVerifiedReturnBooking(
  page: Page,
  slotId: string
): Promise<void> {
  await page.goto('/booking?internalTestBooking=1');
  await startVerifiedReturnBooking(page);
  await page.locator(`[data-patient-slot="${slotId}"]`).click();
  await page.locator('#synthetic-confirmation').check();
  await page.locator('#confirm-patient-booking').click();
  await expect(page.locator('#booking-result')).toContainText(
    /\d{4}年\d{1,2}月\d{1,2}日/
  );
}

async function openCreatedBookingManagement(page: Page): Promise<void> {
  await page.locator('#booking-result-manage').click();
  await expect(page.locator('#booking-management-dialog')).toBeVisible();
  await expect(page.locator('.booking-lookup-card')).toBeVisible();
}

async function fillStaffOptInCreateForm(
  page: Page,
  slotId: string,
  noteText?: string
): Promise<void> {
  await page.evaluate(() => {
    window.location.hash = 'appointments-section';
  });
  await showPanel(page, 'booking-section');
  await page.locator('#booking-name').fill('測試患者甲');
  await page.locator('#booking-phone').fill('0912345678');
  await page.locator('#booking-birth-month').fill('05');
  await page.locator('#booking-birth-day').fill('20');
  await page.locator('#booking-nationality [value="domestic"]').check();
  await page.locator('#booking-notice-channel [value="front_desk"]').check();
  await page.locator('#booking-kind [value="initial"]').check();
  await page.locator('#booking-items [data-booking-item]').first().check();
  if (noteText !== undefined)
    await page.locator('#booking-note').fill(noteText);
  await chooseCalendarSlot(page.locator('#slots'), slotId);
  await page.locator('#booking-form button[type="submit"]').click();
  await openBooked(page, '測試患者甲');
}

function upcomingIso(hoursFromNow: number): string {
  return new Date(Date.now() + hoursFromNow * 3_600_000).toISOString();
}

/**
 * 兩天後起的第一個看診日（週三到週六），台北時間 `time`。要兩個時段在同一天時用這個：
 * `upcomingIso` 差一小時，台北晚上十一點以後跑就會跨到隔天。
 * 要把時鐘撥到開始之後的也用這個：`upcomingIso` 在台北 23:59 跑，撥過去就是隔天。
 */
function clinicDayIso(time: string): string {
  const day = new Date(Date.parse(upcomingIso(48)) + 8 * 3_600_000);
  while (day.getUTCDay() < 3) day.setUTCDate(day.getUTCDate() + 1);
  return new Date(
    `${day.toISOString().slice(0, 10)}T${time}:00+08:00`
  ).toISOString();
}

/** iCalendar／Google 日曆網址的 UTC 時間格式：20300102T040000Z。 */
function calendarStamp(iso: string): string {
  return new Date(iso)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
}

test.describe('internal-test booking occupancy overlay', () => {
  test('default /booking keeps the synthetic grid and never lists /v1/slots', async ({
    page
  }) => {
    let slotListCalls = 0;
    await page.route('**/v1/slots**', async (route) => {
      slotListCalls += 1;
      await route.fulfill({
        status: 404,
        json: { error: { code: 'NOT_FOUND' } }
      });
    });

    await page.goto('/booking');
    await page.evaluate(() => window.localStorage.clear());
    await page.reload();

    await openPatientSlotStep(page);
    await expect(page.locator('[data-patient-slot]').first()).toBeVisible();
    expect(slotListCalls).toBe(0);
    await expect(page.locator('#patient-env-boundary')).toContainText(
      '資料只保存在本機瀏覽器'
    );
    await expect(page.locator('#patient-env-boundary')).not.toContainText(
      '內部測試'
    );
    await expect(
      page.locator('.patient-notice .environment-badge')
    ).toContainText('LOCAL TEST ONLY');
    await expect(
      page.locator('.patient-notice .environment-badge')
    ).not.toContainText('內部測試');
    // 給客人看的標題上不放英文小標（測試版徽章與標誌除外）。
    await expect(page.locator('.eyebrow')).toHaveCount(0);
  });

  // test-only-sandbox-baseline.md 的 Hard boundaries 第 5 條：線上版一定要寫 ONLINE PREVIEW。
  test('an online build says ONLINE PREVIEW', async ({ page, baseURL }) => {
    const online = 'http://preview.example.invalid';
    await page.route(`${online}/**`, async (route) => {
      const { pathname, search } = new URL(route.request().url());
      const response = await page.request.get(`${baseURL}${pathname}${search}`);
      await route.fulfill({ response });
    });
    await page.goto(`${online}/booking`);
    await expect(page.locator('.patient-notice .environment-badge')).toHaveText(
      'ONLINE PREVIEW'
    );
    await expect(page.locator('#patient-env-boundary')).toContainText(
      '公開網址持有人可存取'
    );
    // 頁面載好後還在代抓的圖檔先收完；測試先結束的話，那幾次代抓會報錯。
    await page.unrouteAll({ behavior: 'wait' });
  });

  test('opt-in with valid empty read arrays shows the successful empty state', async ({
    page
  }) => {
    await stubV1(page, { slots: [] });
    await page.goto('/booking?internalTestBooking=1');
    await page.evaluate(() => window.localStorage.clear());
    await page.reload();

    await openPatientSlotStep(page);
    const title = page.getByText('目前沒有可以約的時間，請來電');
    await expect(title).toBeVisible();
    // Safari：「沒有」的「有」不能跟著後面的詞換到下一行。
    expect(await pulledDown(title, '可以約的時間')).toEqual([]);
    await expect(page.locator('[data-patient-slot]')).toHaveCount(0);
    await expect(page.getByRole('button', { name: '重試' })).toHaveCount(0);
    await expect(page.locator('#patient-env-boundary')).toHaveText(
      '內部測試頁面 · 非正式上線'
    );
    await expect(
      page.locator('.patient-notice .environment-badge')
    ).toContainText('內部測試');
  });

  const fixedReadSlot = {
    slotId: 'slot_retry_open',
    kind: 'initial',
    startsAt: '2030-01-02T04:00:00.000Z',
    available: true
  };
  const stateReadFailures: Array<{
    endpoint: StateReadName;
    label: string;
    failure: StateReadFailure;
  }> = [
    { endpoint: 'slots', label: 'slots HTTP 401', failure: 401 },
    { endpoint: 'slots', label: 'slots HTTP 403', failure: 403 },
    { endpoint: 'slots', label: 'slots HTTP 503', failure: 503 },
    { endpoint: 'slots', label: 'slots network failure', failure: 'network' },
    { endpoint: 'schedule', label: 'schedule HTTP 401', failure: 401 },
    { endpoint: 'schedule', label: 'schedule HTTP 403', failure: 403 },
    { endpoint: 'schedule', label: 'schedule HTTP 503', failure: 503 },
    {
      endpoint: 'schedule',
      label: 'schedule network failure',
      failure: 'network'
    }
    // 匿名病患的 /booking 不讀 /v1/bookings，沒有 bookings 失敗案例；員工頁由單元測試涵蓋。
  ];

  for (const readFailure of stateReadFailures) {
    test(`initial ${readFailure.label} shows a retry and recovers without mutation`, async ({
      page
    }) => {
      await page.clock.install({ time: new Date('2030-01-01T00:00:00.000Z') });
      await page.addInitScript(() => window.localStorage.clear());
      const posted = await stubV1(
        page,
        { slots: [fixedReadSlot] },
        'closed',
        {},
        { readFailures: { [readFailure.endpoint]: readFailure.failure } }
      );
      await page.goto('/booking?internalTestBooking=1');

      await expect(page.locator('#patient-status')).toContainText(
        '現在讀不到可以約的時間'
      );
      await expect(page.getByRole('button', { name: '重試' })).toBeVisible();
      // 同一件事只在上面說一次。
      await expect(page.locator('#patient-slots')).toBeEmpty();
      await expect(page.locator('#patient-slots')).not.toContainText(
        '目前沒有可以約的時間'
      );
      await expect(
        page.locator('#patient-services [data-service]').first()
      ).toBeDisabled();
      await expect(page.locator('[data-patient-slot]')).toHaveCount(0);

      await page.getByRole('button', { name: '重試' }).click();
      await expect(page.locator('[data-booking-type="initial"]')).toBeEnabled();
      await openPatientSlotStep(page);
      await expect(
        page.locator('[data-patient-slot="slot_retry_open"]')
      ).toBeVisible();
      expect(posted.body).toBeUndefined();
    });
  }

  test('keeps malformed reads closed until retry', async ({ page }) => {
    await page.clock.install({ time: new Date('2030-01-01T00:00:00.000Z') });
    await page.addInitScript(() => window.localStorage.clear());
    const posted = await stubV1(page, { slots: [fixedReadSlot] });
    await page.goto('/booking?internalTestBooking=1');
    await openPatientSlotStep(page);
    let malformed = true;
    await page.route('**/v1/schedule', async (route) => {
      if (!malformed) {
        await route.fallback();
        return;
      }
      await route.fulfill({
        json: {
          publishedVersion: 1,
          publishedAt: '2030-01-01T00:00:00.000Z',
          schedule: { timeZone: 'Asia/Taipei' }
        }
      });
    });
    await page.evaluate((key) => {
      window.dispatchEvent(new StorageEvent('storage', { key }));
    }, storageKey);
    const status = page.locator('#patient-read-status');
    await expect(status).toContainText('現在讀不到可以約的時間');
    await expect(status).not.toContainText('weeklyAvailability');
    await expect(page.locator('[data-patient-slot]')).toHaveCount(0);
    await expect(
      page.locator('#patient-services [data-service]').first()
    ).toBeDisabled();
    malformed = false;
    await status.getByRole('button', { name: '重試' }).click();
    await expect(
      page.locator('[data-patient-slot="slot_retry_open"]')
    ).toBeVisible();
    expect(posted.body).toBeUndefined();
  });

  test('storage refresh failure removes stale availability and retries reads only', async ({
    page
  }) => {
    await page.clock.install({ time: new Date('2030-01-01T00:00:00.000Z') });
    await page.addInitScript(() => window.localStorage.clear());
    const readFailures: Partial<Record<StateReadName, StateReadFailure>> = {};
    const posted = await stubV1(
      page,
      { slots: [fixedReadSlot] },
      'closed',
      {},
      { readFailures }
    );
    await page.goto('/booking?internalTestBooking=1');
    await openPatientSlotStep(page);
    await expect(
      page.locator('[data-patient-slot="slot_retry_open"]')
    ).toBeVisible();

    readFailures.slots = 403;
    await page.evaluate((key) => {
      window.dispatchEvent(new StorageEvent('storage', { key }));
    }, storageKey);

    await expect(page.locator('#patient-status')).toContainText(
      '現在讀不到可以約的時間'
    );
    await expect(
      page.locator('#patient-read-status').getByRole('button', { name: '重試' })
    ).toBeVisible();
    // 同一件事只在上面說一次。
    await expect(page.locator('#patient-slots')).toBeEmpty();
    await expect(page.locator('#patient-slots')).not.toContainText(
      '目前沒有可以約的時間'
    );
    await expect(
      page.locator('#patient-services [data-service]').first()
    ).toBeDisabled();
    await expect(page.locator('[data-patient-slot]')).toHaveCount(0);
    await test.info().attach('synthetic-read-failure', {
      body: await page.screenshot(),
      contentType: 'image/png'
    });

    await page.getByRole('button', { name: '重試' }).click();
    await expect(page.locator('[data-booking-type="initial"]')).toBeEnabled();
    await expect(page.locator('[data-booking-step="2"]')).toBeVisible();
    await expect(
      page.locator('[data-patient-slot="slot_retry_open"]')
    ).toBeVisible();
    expect(posted.body).toBeUndefined();
  });

  test('an older successful read cannot reopen availability after a newer failed refresh', async ({
    page
  }) => {
    await page.clock.install({ time: new Date('2030-01-01T00:00:00.000Z') });
    await page.addInitScript(() => window.localStorage.clear());
    const posted = await stubV1(page, { slots: [fixedReadSlot] });
    await page.goto('/booking?internalTestBooking=1');
    await openPatientSlotStep(page);
    await expect(
      page.locator('[data-patient-slot="slot_retry_open"]')
    ).toBeVisible();

    let slotReads = 0;
    let releaseOlder: (() => void) | undefined;
    const holdOlder = new Promise<void>((resolve) => {
      releaseOlder = resolve;
    });
    await page.route('**/v1/slots', async (route) => {
      slotReads += 1;
      if (slotReads === 1) {
        await holdOlder;
        await route.fulfill({ json: { slots: [fixedReadSlot] } });
      } else if (slotReads === 2 || slotReads === 3) {
        await route.fulfill({
          status: 503,
          json: {
            error: {
              code: 'SERVICE_UNAVAILABLE',
              message: 'synthetic read failure'
            }
          }
        });
      } else {
        await route.fallback();
      }
    });
    await page.evaluate((key) => {
      window.dispatchEvent(new StorageEvent('storage', { key }));
    }, storageKey);
    await expect.poll(() => slotReads).toBe(1);
    await page.evaluate((key) => {
      window.dispatchEvent(new StorageEvent('storage', { key }));
    }, storageKey);
    await expect(page.locator('#patient-read-status')).toContainText(
      '現在讀不到可以約的時間'
    );

    const olderLastRead = page.waitForResponse(
      (response) =>
        response.url().endsWith('/v1/schedule') &&
        response.request().method() === 'GET'
    );
    if (releaseOlder === undefined)
      throw new Error('Synthetic read barrier was not registered');
    releaseOlder();
    await (await olderLastRead).finished();
    await test.info().attach('synthetic-stale-read-rejected', {
      body: await page.screenshot(),
      contentType: 'image/png'
    });
    await expect(page.locator('#patient-read-status')).toContainText(
      '現在讀不到可以約的時間'
    );
    await expect(page.getByRole('button', { name: '重試' })).toBeVisible();
    await expect(page.locator('[data-patient-slot]')).toHaveCount(0);
    await expect(page.locator('#patient-slots')).not.toContainText(
      '目前沒有可以約的時間'
    );

    await page.getByRole('button', { name: '重試' }).click();
    await expect(
      page.locator('[data-patient-slot="slot_retry_open"]')
    ).toBeVisible();
    expect(posted.body).toBeUndefined();
  });

  test('opt-in overlays published occupancy and keeps occupied slots unbookable', async ({
    page
  }) => {
    const openStartsAt = clinicDayIso('14:00');
    const takenStartsAt = clinicDayIso('15:00');
    await stubV1(page, {
      slots: [
        {
          slotId: 'slot_overlay_open',
          kind: 'initial',
          startsAt: openStartsAt,
          available: true
        },
        {
          slotId: 'slot_overlay_taken',
          kind: 'initial',
          startsAt: takenStartsAt,
          available: false
        }
      ]
    });

    await page.goto('/booking?internalTestBooking=1');
    await page.evaluate(() => window.localStorage.clear());
    await page.reload();
    await openPatientSlotStep(page);

    await expect(page.locator('[data-patient-slot]')).toHaveCount(1);
    await expect(
      page.locator('[data-patient-slot="slot_overlay_open"]')
    ).toBeVisible();
    await expect(
      page.locator('[data-patient-slot="slot_overlay_taken"]')
    ).toHaveCount(0);
  });

  test('staff start distinguishes browser-local data from the internal-test overlay', async ({
    page
  }) => {
    await login(page);
    await page.reload();
    await expect(page.locator('#status')).toHaveText('資料只存此瀏覽器。');

    await stubV1(page, { slots: [] }, 'closed', {}, { listBookings: () => [] });
    await login(page, undefined, {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await page.reload();
    await expect(page.locator('#status')).toHaveText(
      '已載入診所測試伺服器的預約資料。'
    );
  });

  test('staff opt-in with a valid empty slot list hides the synthetic bookable grid', async ({
    page
  }) => {
    await stubV1(page, { slots: [] });
    await login(page, 'admin', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await page.evaluate(() => {
      window.location.hash = 'appointments-section';
    });
    await showPanel(page, 'booking-section');
    await expect(page.locator('#slots')).toContainText('目前沒有可約的時段');
    await expect(page.locator('#slots [data-select-slot]')).toHaveCount(0);
    await expect(page.locator('#environment-label')).toHaveText('內部測試');
  });

  test('opt-in create posts /v1/bookings without patient fields', async ({
    page
  }) => {
    const startsAt = upcomingIso(48);
    const endsAt = upcomingIso(48.5);
    const posted = await stubV1(
      page,
      {
        slots: [
          {
            slotId: 'slot_overlay_open',
            kind: 'initial',
            startsAt,
            available: true
          }
        ]
      },
      {
        appointmentId: 'appointment_api_001',
        status: 'confirmed',
        startsAt,
        endsAt
      }
    );

    await page.goto('/booking?internalTestBooking=1');
    await page.evaluate(() => window.localStorage.clear());
    await page.reload();
    await openPatientSlotStep(page);
    await page.locator('[data-patient-slot="slot_overlay_open"]').click();
    await fillPatientCreateForm(page);
    await page.locator('#confirm-patient-booking').click();

    await expect(page.locator('#booking-result')).toContainText(
      /\d{4}年\d{1,2}月\d{1,2}日/
    );
    expect(posted.body).toMatchObject({
      slotId: 'slot_overlay_open',
      serviceId: expect.any(String),
      bookingKind: 'initial'
    });
    expect(posted.body).not.toHaveProperty('patient');
    expect(posted.body?.idempotencyKey).toEqual(
      expect.stringMatching(/^.{16,}$/)
    );
  });

  test('opt-in create does not keep a local booking when /v1/bookings is closed', async ({
    page
  }) => {
    const startsAt = upcomingIso(48);
    await stubV1(
      page,
      {
        slots: [
          {
            slotId: 'slot_overlay_open',
            kind: 'initial',
            startsAt,
            available: true
          }
        ]
      },
      'closed'
    );

    await page.goto('/booking?internalTestBooking=1');
    await page.evaluate(() => window.localStorage.clear());
    await page.reload();
    await openPatientSlotStep(page);
    await page.locator('[data-patient-slot="slot_overlay_open"]').click();
    await fillPatientCreateForm(page);
    await page.locator('#confirm-patient-booking').click();

    // 503 結果不明：不能說「未送出」，要請患者先確認（web-booking-1-1）。
    await expect(page.locator('#patient-submit-status')).toContainText(
      '還不確定有沒有約成'
    );
    await expect(page.locator('#booking-result')).not.toContainText(
      'appointment_'
    );
    await expect(page.locator('[data-booking-step="3"]')).toBeVisible();
  });

  test('initial booking remains read-only for patient management without verified identity', async ({
    page
  }) => {
    const startsAt = upcomingIso(48);
    const posted = await stubV1(
      page,
      {
        slots: [
          {
            slotId: 'slot_initial_readonly',
            kind: 'initial',
            startsAt,
            available: true
          }
        ]
      },
      {
        appointmentId: 'appointment_initial_readonly',
        status: 'confirmed',
        startsAt
      }
    );
    await createOptInBooking(page, 'slot_initial_readonly');
    // 初診不能在網頁更改：完成頁只給電話，從頁首查詢也只能看。
    await expect(page.locator('#booking-result-manage')).toBeHidden();
    await expect(page.locator('#booking-complete-phone')).toBeVisible();
    await page.locator('#booking-management-open').click();
    await expect(page.locator('.booking-lookup-card')).toContainText('初診');
    await expect(page.locator('.booking-lookup-card')).toContainText(
      '要改期或取消，請來電 02-2577-1314。'
    );
    await expect(
      page.locator('[data-managed-cancel], [data-managed-reschedule]')
    ).toHaveCount(0);
    expect(posted.cancel.path).toBeUndefined();
    expect(posted.reschedule.path).toBeUndefined();
    expect(posted.createHeaders?.['x-return-session']).toBeUndefined();
  });

  test('opt-in cancel posts /v1/bookings/:id/cancel without patient fields', async ({
    page
  }) => {
    const startsAt = upcomingIso(48);
    const endsAt = upcomingIso(48.5);
    const posted = await stubV1(
      page,
      {
        slots: [
          {
            slotId: 'slot_overlay_open',
            kind: 'follow_up',
            startsAt,
            available: true
          }
        ]
      },
      {
        appointmentId: 'appointment_api_001',
        status: 'confirmed',
        startsAt,
        endsAt
      },
      {
        cancel: {
          appointmentId: 'appointment_api_001',
          status: 'cancelled',
          startsAt,
          endsAt
        }
      },
      {
        returnLookup: {
          outcome: 'schedule',
          sessionId: 'return_session_test_001'
        }
      }
    );

    await createVerifiedReturnBooking(page, 'slot_overlay_open');
    await openCreatedBookingManagement(page);
    await page.locator('[data-managed-cancel]').click();
    await page.getByRole('button', { name: '確認取消' }).click();

    await expect(page.locator('#booking-complete-heading')).toHaveText(
      '預約已取消'
    );
    expect(posted.cancel.path).toBe('/v1/bookings/appointment_api_001/cancel');
    expect(posted.cancel.body).not.toHaveProperty('patient');
    expect(posted.cancel.body?.idempotencyKey).toEqual(
      expect.stringMatching(/^.{16,}$/)
    );
  });

  test('opt-in cancel after the day-10:00 cutoff stays local and asks to call', async ({
    page
  }) => {
    const startsAt = '2020-01-02T04:00:00.000Z';
    const appointmentId = 'appointment_api_cutoff';
    const posted = await stubV1(
      page,
      { slots: [] },
      'closed',
      { cancel: 'closed' },
      {
        returnLookup: {
          outcome: 'existing',
          sessionId: 'return_session_test_001',
          appointmentId,
          startsAt
        },
        getBooking: {
          appointmentId,
          status: 'confirmed',
          startsAt,
          bookingKind: 'follow_up',
          slotId: 'slot_cutoff'
        }
      }
    );
    await page.goto('/booking?internalTestBooking=1');
    await verifyReturnPatient(page);
    await expect(page.locator('.booking-lookup-card')).toBeVisible();

    await expect(page.locator('[data-managed-cancel]')).toHaveCount(0);
    await expect(page.locator('#booking-management-dialog')).toContainText(
      '當天 10:00 後要取消或更改，請來電。'
    );
    await expect(page.locator('.booking-phone-fallback')).toContainText(
      '02-2577-1314'
    );
    expect(posted.cancel.path).toBeUndefined();
  });

  test('opt-in cancel does not succeed locally when /v1 cancel is closed', async ({
    page
  }) => {
    const startsAt = upcomingIso(48);
    const posted = await stubV1(
      page,
      {
        slots: [
          {
            slotId: 'slot_overlay_open',
            kind: 'follow_up',
            startsAt,
            available: true
          }
        ]
      },
      {
        appointmentId: 'appointment_api_001',
        status: 'confirmed',
        startsAt,
        endsAt: upcomingIso(48.5)
      },
      { cancel: 'closed' },
      {
        returnLookup: {
          outcome: 'schedule',
          sessionId: 'return_session_test_001'
        }
      }
    );

    await createVerifiedReturnBooking(page, 'slot_overlay_open');
    await openCreatedBookingManagement(page);
    await page.locator('[data-managed-cancel]').click();
    await page.getByRole('button', { name: '確認取消' }).click();

    await expect(page.locator('#booking-lookup-status')).toContainText(
      '服務暫時無法使用，請稍後再試。'
    );
    await expect(page.locator('#booking-complete-heading')).toHaveText(
      '預約已建立'
    );
    expect(posted.cancel.path).toBe('/v1/bookings/appointment_api_001/cancel');
  });

  test('opt-in reschedule posts /v1/bookings/:id/reschedule without patient fields', async ({
    page
  }) => {
    const startsAt = upcomingIso(48);
    const altStartsAt = upcomingIso(72);
    const posted = await stubV1(
      page,
      {
        slots: [
          {
            slotId: 'slot_overlay_open',
            kind: 'follow_up',
            startsAt,
            available: true
          },
          {
            slotId: 'slot_overlay_alt',
            kind: 'follow_up',
            startsAt: altStartsAt,
            available: true
          }
        ]
      },
      {
        appointmentId: 'appointment_api_001',
        status: 'confirmed',
        startsAt,
        endsAt: upcomingIso(48.5)
      },
      {
        reschedule: {
          appointmentId: 'appointment_api_001',
          status: 'confirmed',
          startsAt: altStartsAt,
          endsAt: upcomingIso(72.5)
        }
      },
      {
        returnLookup: {
          outcome: 'schedule',
          sessionId: 'return_session_test_001'
        }
      }
    );

    await createVerifiedReturnBooking(page, 'slot_overlay_open');
    await openCreatedBookingManagement(page);
    await pickRescheduleSlot(page, 'slot_overlay_alt');
    await page.getByRole('button', { name: '確認改期' }).click();

    await expect(page.locator('#booking-complete-heading')).toHaveText(
      '預約已改期'
    );
    expect(posted.reschedule.path).toBe(
      '/v1/bookings/appointment_api_001/reschedule'
    );
    expect(posted.reschedule.body).toMatchObject({
      targetSlotId: 'slot_overlay_alt'
    });
    // 「誰要改的」是櫃台才填的；客人自己改的不帶這一欄。
    expect(posted.reschedule.body).not.toHaveProperty('changeRequestedBy');
    expect(posted.reschedule.body).not.toHaveProperty('patient');
    expect(posted.reschedule.body?.idempotencyKey).toEqual(
      expect.stringMatching(/^.{16,}$/)
    );
  });

  test('opt-in staff create posts intake (not a local patient id) then complete hits /v1', async ({
    page
  }) => {
    const startsAt = clinicDayIso('14:00');
    const endsAt = clinicDayIso('14:30');
    const posted = await stubV1(
      page,
      {
        slots: [
          {
            slotId: 'slot_overlay_open',
            kind: 'initial',
            startsAt,
            available: true
          }
        ]
      },
      {
        appointmentId: 'appointment_api_001',
        status: 'confirmed',
        startsAt,
        endsAt
      },
      {
        arrive: {
          appointmentId: 'appointment_api_001',
          status: 'arrived',
          startsAt,
          endsAt
        },
        complete: {
          appointmentId: 'appointment_api_001',
          status: 'completed',
          startsAt,
          endsAt
        }
      }
    );

    await login(page, 'admin', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await fillStaffOptInCreateForm(page, 'slot_overlay_open');
    expect(posted.body).toMatchObject({
      slotId: 'slot_overlay_open',
      serviceId: expect.any(String),
      bookingKind: 'initial',
      noticeChannel: 'front_desk',
      intake: {
        name: '測試患者甲',
        phone: '0912345678',
        birthDate: '--05-20',
        nationality: 'domestic'
      }
    });
    expect(posted.body?.['intake']).not.toHaveProperty('privacyConsent');
    // F-1126-02: a browser-generated patient_001 must never leave the browser.
    expect(posted.body).not.toHaveProperty('onBehalfPatientId');
    expect(posted.body).not.toHaveProperty('patient');
    expect(posted.body?.idempotencyKey).toEqual(
      expect.stringMatching(/^.{16,}$/)
    );

    await showAllAppointments(page);
    const card = page.locator('[data-appointment-card="appointment_api_001"]');
    // 到診只能在預約當天記（VISIT-TRANSITION-TIMING-2026-12-02）。
    await setWorkbenchTime(page, Date.parse(startsAt) + 60_000);
    await openCard(card);
    await card.locator('[data-appointment-action="arrive"]').click();
    // 剛處理完的那一筆要標出來；停留拉長，免得慢機器還沒讀到就收掉。
    await page.evaluate(() =>
      document.documentElement.style.setProperty('--motion-attention', '3000ms')
    );
    await page.getByRole('button', { name: '確認到診' }).click();
    await expect(card).toHaveClass(/is-flash/);
    await expect(page.locator('#status')).toContainText('已記錄到診');
    await expect(card).not.toHaveClass(/is-flash/);
    expect(posted.arrive.path).toBe('/v1/bookings/appointment_api_001/arrive');

    await card.locator('[data-appointment-action="complete"]').click();
    await page.locator('.confirm-dialog button.button-primary').click();
    await expect(page.locator('#status')).toContainText('看診已完成');
    expect(posted.complete.path).toBe(
      '/v1/bookings/appointment_api_001/complete'
    );
    expect(posted.complete.body).not.toHaveProperty('patient');
    expect(posted.complete.body?.idempotencyKey).toEqual(
      expect.stringMatching(/^.{16,}$/)
    );
  });

  test('opt-in staff no-show posts /v1/bookings/:id/no-show without patient fields', async ({
    page
  }) => {
    const startsAt = clinicDayIso('14:00');
    const endsAt = clinicDayIso('14:30');
    const posted = await stubV1(
      page,
      {
        slots: [
          {
            slotId: 'slot_overlay_open',
            kind: 'initial',
            startsAt,
            available: true
          }
        ]
      },
      {
        appointmentId: 'appointment_api_002',
        status: 'confirmed',
        startsAt,
        endsAt
      },
      {
        noShow: {
          appointmentId: 'appointment_api_002',
          status: 'no_show',
          startsAt,
          endsAt
        }
      }
    );

    await login(page, 'admin', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await fillStaffOptInCreateForm(page, 'slot_overlay_open');
    await showAllAppointments(page);
    const card = page.locator('[data-appointment-card="appointment_api_002"]');
    // 爽約只能在預約開始後記（VISIT-TRANSITION-TIMING-2026-12-02）。
    await setWorkbenchTime(page, Date.parse(startsAt) + 60_000);
    await openCard(card);
    await card.locator('[data-appointment-action="no_show"]').click();
    await page.getByRole('button', { name: '標記爽約', exact: true }).click();

    await expect(page.locator('#status')).toContainText('已標記爽約');
    expect(posted.noShow.path).toBe('/v1/bookings/appointment_api_002/no-show');
    expect(posted.noShow.body).not.toHaveProperty('patient');
    expect(posted.noShow.body?.idempotencyKey).toEqual(
      expect.stringMatching(/^.{16,}$/)
    );
  });

  test('opt-in staff complete does not succeed locally when /v1 complete is closed', async ({
    page
  }) => {
    const startsAt = clinicDayIso('14:00');
    await stubV1(
      page,
      {
        slots: [
          {
            slotId: 'slot_overlay_open',
            kind: 'initial',
            startsAt,
            available: true
          }
        ]
      },
      {
        appointmentId: 'appointment_api_001',
        status: 'confirmed',
        startsAt,
        endsAt: clinicDayIso('14:30')
      },
      {
        arrive: {
          appointmentId: 'appointment_api_001',
          status: 'arrived',
          startsAt,
          endsAt: clinicDayIso('14:30')
        },
        complete: 'closed'
      }
    );

    await login(page, 'admin', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await fillStaffOptInCreateForm(page, 'slot_overlay_open');
    await showAllAppointments(page);
    const card = page.locator('[data-appointment-card="appointment_api_001"]');
    // 到診只能在預約當天記（VISIT-TRANSITION-TIMING-2026-12-02）。
    await setWorkbenchTime(page, Date.parse(startsAt) + 60_000);
    await openCard(card);
    await card.locator('[data-appointment-action="arrive"]').click();
    await page.getByRole('button', { name: '確認到診' }).click();
    await expect(page.locator('#status')).toContainText('已記錄到診');
    await card.locator('[data-appointment-action="complete"]').click();
    await page.locator('.confirm-dialog button.button-primary').click();

    await expect(page.locator('#status')).toContainText(
      '服務暫時無法使用，請稍後再試。'
    );
    await expect(card).toContainText('已到診');
  });

  test('opt-in staff complete-without-card posts the new endpoint', async ({
    page
  }) => {
    const startsAt = clinicDayIso('14:00');
    const posted = await stubV1(
      page,
      {
        slots: [
          {
            slotId: 'slot_overlay_open',
            kind: 'initial',
            startsAt,
            available: true
          }
        ]
      },
      {
        appointmentId: 'appointment_api_001',
        status: 'confirmed',
        startsAt,
        endsAt: clinicDayIso('14:30')
      },
      {
        arrive: {
          appointmentId: 'appointment_api_001',
          status: 'arrived',
          startsAt,
          endsAt: clinicDayIso('14:30')
        },
        completeWithoutCard: {
          appointmentId: 'appointment_api_001',
          status: 'completed',
          startsAt,
          endsAt: clinicDayIso('14:30')
        }
      }
    );

    await login(page, 'admin', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await fillStaffOptInCreateForm(page, 'slot_overlay_open');
    await showAllAppointments(page);
    const card = page.locator('[data-appointment-card="appointment_api_001"]');
    // 到診只能在預約當天記（VISIT-TRANSITION-TIMING-2026-12-02）。
    await setWorkbenchTime(page, Date.parse(startsAt) + 60_000);
    await openCard(card);
    await card.locator('[data-appointment-action="arrive"]').click();
    await page.getByRole('button', { name: '確認到診' }).click();
    await expect(page.locator('#status')).toContainText('已記錄到診');
    await openCard(card);
    await card
      .locator('[data-appointment-action="complete_without_card"]')
      .click();
    await page.locator('.confirm-dialog button.button-primary').click();

    await expect(page.locator('#status')).toContainText('未帶健保卡');
    expect(posted.completeWithoutCard.path).toBe(
      '/v1/bookings/appointment_api_001/complete-without-card'
    );
    expect(posted.completeWithoutCard.body).not.toHaveProperty('patientId');
  });

  test('a booking created with a note tells the counter when the note was not saved', async ({
    page
  }) => {
    const startsAt = upcomingIso(48);
    const posted = await stubV1(
      page,
      {
        slots: [
          {
            slotId: 'slot_overlay_open',
            kind: 'initial',
            startsAt,
            available: true
          }
        ]
      },
      {
        appointmentId: 'appointment_api_001',
        status: 'confirmed',
        startsAt,
        endsAt: upcomingIso(48.5)
      },
      { notes: 'closed' }
    );

    await login(page, 'admin', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await fillStaffOptInCreateForm(page, 'slot_overlay_open', '櫃台備註');

    await expect(page.locator('#booking-done')).toContainText(
      '備註可能沒有存到，請打開這一筆確認。'
    );
    expect(posted.notes.path).toBe('/v1/bookings/appointment_api_001/notes');
  });

  test('opt-in staff notes post /v1/bookings/:id/notes', async ({ page }) => {
    const startsAt = upcomingIso(48);
    const posted = await stubV1(
      page,
      {
        slots: [
          {
            slotId: 'slot_overlay_open',
            kind: 'initial',
            startsAt,
            available: true
          }
        ]
      },
      {
        appointmentId: 'appointment_api_001',
        status: 'confirmed',
        startsAt,
        endsAt: upcomingIso(48.5)
      },
      {
        notes: {
          appointmentId: 'appointment_api_001',
          noteTags: ['same_day'],
          noteText: '櫃台備註'
        }
      }
    );

    await login(page, 'admin', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await fillStaffOptInCreateForm(page, 'slot_overlay_open');
    await showAllAppointments(page);
    const card = page.locator('[data-appointment-card="appointment_api_001"]');
    await openCard(card);
    const form = page.locator('[data-notes-form="appointment_api_001"]');
    await expect(form).toBeVisible();
    await form.locator('[name="noteText"]').fill('櫃台備註');
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await page.evaluate(() =>
      document.documentElement.style.setProperty('--motion-attention', '3000ms')
    );
    await form.getByRole('button', { name: '儲存', exact: true }).click();

    // The open card has its own gradient: the mark must cover it, not sit under
    // it. This config asks for reduced motion, so the mark is a still colour.
    await expect(card).toHaveClass(/is-flash/);
    await expect(card).toHaveClass(/is-open/);
    await expect(card).toHaveCSS('background-image', 'none');
    await expect(page.locator('#status')).toContainText('備註已更新');
    await expect(card).not.toHaveClass(/is-flash/);
    expect(pageErrors).toEqual([]);
    expect(posted.notes.path).toBe('/v1/bookings/appointment_api_001/notes');
    expect(posted.notes.body).toMatchObject({
      noteTags: [],
      noteText: '櫃台備註'
    });
    expect(posted.notes.body).not.toHaveProperty('patientId');
  });

  test('opt-in staff reschedule posts /v1/bookings/:id/reschedule without patient fields', async ({
    page
  }) => {
    const startsAt = upcomingIso(48);
    const altStartsAt = upcomingIso(72);
    const posted = await stubV1(
      page,
      {
        slots: [
          {
            slotId: 'slot_overlay_open',
            kind: 'initial',
            startsAt,
            available: true
          },
          {
            slotId: 'slot_overlay_alt',
            kind: 'initial',
            startsAt: altStartsAt,
            available: true
          }
        ]
      },
      {
        appointmentId: 'appointment_api_001',
        status: 'confirmed',
        startsAt,
        endsAt: upcomingIso(48.5)
      },
      {
        reschedule: {
          appointmentId: 'appointment_api_001',
          status: 'confirmed',
          startsAt: altStartsAt,
          endsAt: upcomingIso(72.5)
        }
      }
    );

    await login(page, 'admin', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await fillStaffOptInCreateForm(page, 'slot_overlay_open');
    await showAllAppointments(page);
    const card = page.locator('[data-appointment-card="appointment_api_001"]');
    await openCard(card);
    await card.locator('[data-card-reschedule]').click();
    const form = page.locator('[data-reschedule-form="appointment_api_001"]');
    await expect(form).toBeVisible();
    // 按鈕旁寫還缺什麼；按鈕照樣可以按，漏選時原本的提醒照舊。
    const hint = form.locator('[data-reschedule-hint]');
    const submit = form.getByRole('button', { name: '確認改期' });
    await expect(hint).toHaveText('還沒選日期，還沒選是誰要改的');
    // 原本約的那天標出來；按了日期，才輪到「還沒選時間」。
    const original = form.locator('[data-slot-day]', { hasText: '原本' });
    await expect(original).toHaveCount(1);
    await expect(original).toHaveAccessibleName(/，原本，1 個時段$/);
    await original.click();
    await expect(hint).toHaveText('還沒選時間，還沒選是誰要改的');
    await chooseCalendarSlot(form, 'slot_overlay_alt');
    await expect(hint).toHaveText(`${said(altStartsAt)}，還沒選是誰要改的`);
    await submit.click();
    await expect(form.locator('[data-card-error]')).toHaveText(
      '請先選是客人要改，還是診所要改。'
    );
    expect(posted.reschedule.path).toBeUndefined();
    await chooseWho(form, 'clinic');
    await expect(hint).toHaveText(said(altStartsAt));
    await submit.click();

    await expect(page.locator('#status')).toContainText('預約已改期');
    expect(posted.reschedule.path).toBe(
      '/v1/bookings/appointment_api_001/reschedule'
    );
    expect(posted.reschedule.body).toMatchObject({
      targetSlotId: 'slot_overlay_alt',
      changeRequestedBy: 'clinic'
    });
    expect(posted.reschedule.body).not.toHaveProperty('patient');
    expect(posted.reschedule.body?.idempotencyKey).toEqual(
      expect.stringMatching(/^.{16,}$/)
    );
  });

  test('opt-in staff cancel posts /v1/bookings/:id/cancel without patient fields', async ({
    page
  }) => {
    const startsAt = upcomingIso(48);
    const posted = await stubV1(
      page,
      {
        slots: [
          {
            slotId: 'slot_overlay_open',
            kind: 'initial',
            startsAt,
            available: true
          }
        ]
      },
      {
        appointmentId: 'appointment_api_001',
        status: 'confirmed',
        startsAt,
        endsAt: upcomingIso(48.5)
      },
      {
        cancel: {
          appointmentId: 'appointment_api_001',
          status: 'cancelled',
          startsAt,
          endsAt: upcomingIso(48.5)
        }
      }
    );

    await login(page, 'admin', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await fillStaffOptInCreateForm(page, 'slot_overlay_open');
    await showAllAppointments(page);
    const card = page.locator('[data-appointment-card="appointment_api_001"]');
    await openCard(card);
    await card.locator('[data-appointment-action="cancel"]').click();
    const cancelPanel = card.locator('[data-appointment-form="cancel"]');
    await chooseWho(cancelPanel, 'patient');
    await cancelPanel.locator('button[type="submit"]').click();

    await expect(page.locator('#status')).toContainText('預約已取消');
    expect(posted.cancel.body).toMatchObject({ changeRequestedBy: 'patient' });
    expect(posted.cancel.path).toBe('/v1/bookings/appointment_api_001/cancel');
    expect(posted.cancel.body).not.toHaveProperty('patient');
    expect(posted.cancel.body?.idempotencyKey).toEqual(
      expect.stringMatching(/^.{16,}$/)
    );
  });

  test('opaque-only input does not bypass phone and birthday verification', async ({
    page
  }) => {
    const startsAt = upcomingIso(48);
    const posted = await stubV1(
      page,
      'closed',
      'closed',
      {},
      {
        getBooking: {
          appointmentId: 'appointment_api_001',
          status: 'confirmed',
          startsAt,
          endsAt: upcomingIso(48.5)
        }
      }
    );

    await page.goto('/booking?internalTestBooking=1');
    await page.evaluate(() => window.localStorage.clear());
    await page.reload();
    await page.locator('#booking-management-open').click();
    await page.locator('#booking-lookup-phone').fill('appointment_api_001');
    await page.locator('#booking-lookup-form button[type="submit"]').click();

    // 漏填出生月日是本地就能判斷的：指出欄位，不送出請求。
    await expect(page.locator('#booking-lookup-status')).toContainText(
      '請填寫出生的月份。'
    );
    await expect(page.locator('.booking-lookup-card')).toHaveCount(0);
    expect(posted.query.path).toBeUndefined();
    expect(posted.returnLookup.path).toBeUndefined();
  });

  // AUD-11：GET /v1/bookings/:id 的回應帶 bookingKind 與 slotId，但查詢卡沒有
  // 把它們留下來，於是改期選項（同掛號別、排除原時段）整個消失。
  test('verified return lookup keeps the booking kind and slot so reschedule options remain', async ({
    page
  }) => {
    const startsAt = upcomingIso(48);
    const altStartsAt = upcomingIso(72);
    const posted = await stubV1(
      page,
      {
        slots: [
          {
            slotId: 'slot_lookup_current',
            kind: 'follow_up',
            startsAt,
            available: true
          },
          {
            slotId: 'slot_lookup_alt',
            kind: 'follow_up',
            startsAt: altStartsAt,
            available: true
          },
          {
            slotId: 'slot_lookup_other_kind',
            kind: 'initial',
            startsAt: upcomingIso(96),
            available: true
          }
        ]
      },
      'closed',
      {
        reschedule: {
          appointmentId: 'appointment_api_001',
          status: 'confirmed',
          startsAt: altStartsAt,
          endsAt: upcomingIso(72.5)
        }
      },
      {
        returnLookup: {
          outcome: 'existing',
          sessionId: 'return_session_test_001',
          appointmentId: 'appointment_api_001',
          startsAt
        },
        getBooking: {
          appointmentId: 'appointment_api_001',
          status: 'confirmed',
          startsAt,
          endsAt: upcomingIso(48.5),
          bookingKind: 'follow_up',
          slotId: 'slot_lookup_current'
        }
      }
    );

    await page.goto('/booking?internalTestBooking=1');
    await page.evaluate(() => window.localStorage.clear());
    await page.reload();
    await verifyReturnPatient(page);

    await expect(page.locator('#booking-lookup-status')).toContainText(
      '找到 1 筆預約'
    );
    await expect(page.locator('.booking-lookup-card')).toContainText('回診');
    // 只有同掛號別、且不是原時段的空位。
    expect(await rescheduleTargets(page)).toEqual(['slot_lookup_alt']);

    await pickRescheduleSlot(page, 'slot_lookup_alt');
    await page.getByRole('button', { name: '確認改期' }).click();
    await expect(page.locator('#booking-lookup-status')).toContainText(
      '預約已改期'
    );
    expect(posted.reschedule.path).toBe(
      '/v1/bookings/appointment_api_001/reschedule'
    );
    expect(posted.reschedule.body).toMatchObject({
      targetSlotId: 'slot_lookup_alt'
    });
  });

  // AUD-12：結果畫面的 .ics 與 Google 日曆網址讀的是建立當下的預約，改期後
  // 沒有跟著更新，患者加入行事曆的仍是舊時間。
  test('reschedule updates the result screen and both calendar exports to the new time', async ({
    page
  }) => {
    const startsAt = upcomingIso(48);
    const altStartsAt = upcomingIso(72);
    await stubV1(
      page,
      {
        slots: [
          {
            slotId: 'slot_overlay_open',
            kind: 'follow_up',
            startsAt,
            available: true
          },
          {
            slotId: 'slot_overlay_alt',
            kind: 'follow_up',
            startsAt: altStartsAt,
            available: true
          }
        ]
      },
      {
        appointmentId: 'appointment_api_001',
        status: 'confirmed',
        startsAt,
        endsAt: upcomingIso(48.5)
      },
      {
        reschedule: {
          appointmentId: 'appointment_api_001',
          status: 'confirmed',
          startsAt: altStartsAt,
          endsAt: upcomingIso(72.5)
        }
      },
      {
        returnLookup: {
          outcome: 'schedule',
          sessionId: 'return_session_test_001'
        }
      }
    );

    await createVerifiedReturnBooking(page, 'slot_overlay_open');
    await openCreatedBookingManagement(page);
    const cardTime = page.locator(
      '.booking-lookup-card .booking-context strong'
    );
    const oldWhen = await cardTime.innerText();
    await pickRescheduleSlot(page, 'slot_overlay_alt');
    await page.getByRole('button', { name: '確認改期' }).click();
    await rescheduleDone(page);
    await expect(page.locator('#booking-complete-heading')).toHaveText(
      '預約已改期'
    );

    // 結果畫面：顯示新時間，不再只說「已改期」。
    const newWhen = await cardTime.innerText();
    expect(newWhen).not.toBe(oldWhen);
    await expect.soft(page.locator('#booking-result')).toContainText(newWhen);
    // 和剛約好一樣精簡（COMPLETE-PAGE-2026-12-26）：不寫項目、地址與健保卡說明。
    await expect
      .soft(page.locator('[data-booking-result]'))
      .not.toContainText(/項目|止鼾|光復北路|健保卡/);
    await expect
      .soft(page.locator('#booking-result'))
      .not.toContainText(oldWhen);

    // 兩種匯出都是新時間。
    await page.locator('#booking-management-close').click();
    const at = calendarStamp(altStartsAt);
    const href = await page
      .locator('#add-to-google-calendar')
      .getAttribute('href');
    expect
      .soft(new URL(href ?? '').searchParams.get('dates'))
      .toBe(`${at}/${at}`);
    expect.soft(href).not.toContain(calendarStamp(startsAt));
  });

  // AUD-13：患者備註經 POST /v1/bookings 送出、由伺服器只在櫃台清單回傳；
  // 工作臺 transport 先前把它丟掉，渲染器永遠看不到。
  test('a patient note from the booking page shows as plain text in the staff list', async ({
    page
  }) => {
    const startsAt = upcomingIso(48);
    const endsAt = upcomingIso(48.5);
    const note = '<b>合成備註</b>：想問術後照護';
    // 伺服器端的替身：回傳剛剛收到的備註，與 BOOKING-NOTE-STORAGE 一致。
    const server: { storedNote?: string } = {};
    const posted = await stubV1(
      page,
      {
        slots: [
          {
            slotId: 'slot_overlay_open',
            kind: 'initial',
            startsAt,
            available: true
          }
        ]
      },
      {
        appointmentId: 'appointment_api_note_001',
        status: 'confirmed',
        startsAt,
        endsAt
      },
      {},
      {
        listBookings: () => [
          {
            appointmentId: 'appointment_api_note_001',
            status: 'confirmed',
            startsAt,
            endsAt,
            bookingKind: 'initial',
            slotId: 'slot_overlay_open',
            patientId: 'patient_opaque_note_001',
            ...(server.storedNote === undefined
              ? {}
              : { patientNote: server.storedNote })
          }
        ]
      }
    );

    await page.goto('/booking?internalTestBooking=1');
    await page.evaluate(() => window.localStorage.clear());
    await page.reload();
    await openPatientSlotStep(page);
    await page.locator('[data-patient-slot="slot_overlay_open"]').click();
    await fillPatientCreateForm(page);
    await page.locator('#patient-note').fill(note);
    await page.locator('#confirm-patient-booking').click();
    await expect(page.locator('#booking-result')).toContainText(
      /\d{4}年\d{1,2}月\d{1,2}日/
    );
    expect(posted.body).toMatchObject({ patientNote: note });
    server.storedNote = posted.body?.patientNote as string;

    await login(page, 'admin', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await page.evaluate(() => {
      window.location.hash = 'appointments-section';
    });
    await showAllAppointments(page);
    const card = page.locator(
      '[data-appointment-card="appointment_api_note_001"]'
    );
    await openCard(card);
    await expect(card.locator('.appt-message')).toHaveText(`客人留言${note}`);
    // 備註是文字，不是標記：沒有任何元素是從備註內容長出來的。
    await expect(card.locator('b:not([data-card-target])')).toHaveCount(0);
  });

  test('shows only the server identity review flag without archived patient refs', async ({
    page
  }) => {
    const startsAt = upcomingIso(48);
    const privateArchivedPatientId = 'patient_private_archived_001';
    await stubV1(
      page,
      { slots: [] },
      'closed',
      {},
      {
        listBookings: () => [
          {
            appointmentId: 'appointment_identity_review',
            status: 'confirmed',
            startsAt,
            bookingKind: 'initial',
            slotId: 'slot_identity_review',
            patientId: 'patient_opaque_review',
            identityReviewRequired: true,
            pendingArchivedPatientIds: [privateArchivedPatientId]
          } as ContractBooking,
          {
            appointmentId: 'appointment_identity_legacy',
            status: 'confirmed',
            startsAt,
            bookingKind: 'initial',
            slotId: 'slot_identity_legacy',
            patientId: 'patient_opaque_legacy'
          }
        ]
      }
    );

    await login(page, undefined, {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await page.evaluate(() => {
      window.location.hash = 'appointments-section';
    });
    await showAllAppointments(page);

    const flaggedCard = page.locator(
      '[data-appointment-card="appointment_identity_review"]'
    );
    const legacyCard = page.locator(
      '[data-appointment-card="appointment_identity_legacy"]'
    );
    await expect(flaggedCard).toContainText('待櫃台確認');
    await expect(legacyCard).not.toContainText('待櫃台確認');
    expect(await page.locator('body').innerHTML()).not.toContain(
      privateArchivedPatientId
    );
  });

  // AUD-15：API 模式的資料會送到診所的測試伺服器；頁面不能照樣說「只存在
  // 瀏覽器」。本機模式的對照在 patient-booking.spec.ts。
  test('API mode states that the data is sent to the clinic test server, not kept only in the browser', async ({
    page
  }) => {
    await stubV1(page, {
      slots: [
        {
          slotId: 'slot_overlay_open',
          kind: 'initial',
          startsAt: upcomingIso(48),
          available: true
        }
      ]
    });
    await page.goto('/booking?internalTestBooking=1');
    await page.evaluate(() => window.localStorage.clear());
    await page.reload();

    const sentToServer = '會送到診所的測試伺服器';
    const browserOnly =
      /只(?:會)?(?:存|保存|留)在?(?:本機|我這台|您這台|這台|目前)/;
    // 資料去向只在公告說一次；另一句只提醒不要填真實資料。
    await expect(page.locator('#patient-preview-warning')).toContainText(
      '勿填真實患者或健康資料'
    );
    await expect(page.locator('#patient-announcement')).toContainText(
      `線上預約測試中：目前為測試版本，輸入的資料${sentToServer}。`
    );
    // 換行點 <wbr> 會被 innerText 讀成看不見的字，比對前先去掉。
    const visible = async (selector: string) =>
      (await page.locator(selector).innerText()).replaceAll('\u200b', '');
    expect((await visible('.patient-notice')).split(sentToServer)).toHaveLength(
      2
    );

    await openPatientSlotStep(page);
    await page.locator('[data-patient-slot="slot_overlay_open"]').click();
    await expect(page.locator('#synthetic-confirmation-text')).toHaveText(
      `我了解此頁為測試版本，填寫的資料${sentToServer}。`
    );

    // 沒勾確認就送出：行內錯誤也要說同一件事。
    await page.locator('#patient-name').fill('測試患者乙');
    await page.locator('#patient-phone').fill('0922333444');
    await fillBirthDate(page, { month: '11', day: '02' });
    await chooseNationality(page);
    await page.locator('#confirm-patient-booking').click();
    await expect(page.locator('#synthetic-confirmation-error')).toContainText(
      sentToServer
    );

    // 畫面上看得見的文字，沒有任何一句還說資料只存在瀏覽器。
    expect(await visible('body')).not.toMatch(browserOnly);
  });

  test('verified return lookup switches the live flow to follow-up slots', async ({
    page
  }) => {
    const posted = await stubV1(
      page,
      {
        slots: [
          {
            slotId: 'slot_follow_up_open',
            kind: 'follow_up',
            startsAt: upcomingIso(48),
            available: true
          }
        ]
      },
      'closed',
      {},
      {
        returnLookup: {
          outcome: 'schedule',
          sessionId: 'return_session_test_001'
        }
      }
    );

    await page.goto('/booking?internalTestBooking=1');
    await startVerifiedReturnBooking(page);
    await expect(page.locator('#patient-status')).toContainText(
      '已確認回診身分'
    );

    // F-W12-10：選時段步驟不再寫時間規則，也不再有「目前選擇」方塊。
    await expect(page.locator('#slot-choice-description')).toHaveCount(0);
    await expect(page.locator('#booking-context')).toHaveCount(0);
    await expect(
      page.locator('[data-patient-slot="slot_follow_up_open"]')
    ).toBeVisible();
    await page.locator('[data-booking-back="1"]').click();
    await expect(page.locator('[data-booking-type="follow_up"]')).toBeEnabled();
    await expect(page.locator('[data-booking-type="initial"]')).toBeDisabled();
    expect(posted.returnLookup).toEqual({
      path: '/v1/return-lookup',
      body: { phone: '0912000001', birthDate: '--01-15' }
    });
  });

  // F-W12-31：查到回診指示先顯示是誰、建議何時回診；患者按按鈕才進選時段。
  async function openReturnInvite(
    page: Page,
    fields: { maskedName?: string; followUpDueAt?: string }
  ): Promise<void> {
    const startsAt = upcomingIso(48);
    await stubV1(
      page,
      {
        slots: [
          {
            slotId: 'slot_invite_follow_up',
            kind: 'follow_up',
            startsAt,
            available: true
          },
          {
            slotId: 'slot_invite_initial',
            kind: 'initial',
            startsAt,
            available: true
          }
        ]
      },
      'closed',
      {},
      {
        returnLookup: {
          outcome: 'schedule',
          sessionId: 'return_session_invite',
          ...fields
        }
      }
    );
    await page.goto('/booking?internalTestBooking=1');
    await verifyReturnPatient(page);
    await expect(page.locator('#booking-lookup-status')).toContainText(
      '找到您的回診資料。'
    );
  }

  test('a return lookup shows the masked name and due date before moving to the slot step', async ({
    page
  }) => {
    // 台北時間是 12月20日 00:15，UTC 還在 19 日：不能直接切 UTC 字串。
    await openReturnInvite(page, {
      maskedName: '王○傑',
      followUpDueAt: '2026-12-19T16:15:00.000Z'
    });
    const card = page.locator('.booking-lookup-card');
    await expect(card).toContainText('王○傑，醫師建議 12月20日前回診。');
    await expect(card).toBeFocused();
    await expect(page.locator('#booking-management-dialog')).toBeVisible();
    await expect(page.locator('[data-booking-step="2"]')).toBeHidden();

    await page.getByRole('button', { name: '預約回診時段' }).click();
    await expect(page.locator('#booking-management-dialog')).toBeHidden();
    await expect(page.locator('#slot-choice-heading')).toBeFocused();
    await expect(
      page.locator('[data-patient-slot="slot_invite_follow_up"]')
    ).toBeVisible();
  });

  test('a return lookup without a due date or name still offers the follow-up button', async ({
    page
  }) => {
    await openReturnInvite(page, {});
    await expect(page.locator('.booking-lookup-card')).toContainText(
      '已確認身分，醫師請您回診，請選一個時段預約。'
    );
    await expect(page.locator('[data-return-book]')).toBeVisible();
  });

  test('closing the return card leaves the initial booking path untouched', async ({
    page
  }) => {
    await openReturnInvite(page, { maskedName: '王○傑' });
    await page.locator('#booking-management-close').click();
    await expect(page.locator('[data-booking-type="initial"]')).toBeEnabled();
    await openPatientSlotStep(page);
    await page.locator('[data-patient-slot="slot_invite_initial"]').click();
    await expect(page.locator('#patient-phone')).toBeVisible();
    await expect(page.locator('#patient-phone')).toHaveValue('');
    await expect(page.locator('#patient-birth-month')).toHaveValue('');
  });

  // OWNER-ANSWERS-2026-12-27
  test('回診沒勾確認不能送出：同一句提示與焦點，勾了才送', async ({ page }) => {
    await openReturnInvite(page, {});
    await page.locator('[data-return-book]').click();
    await page.locator('[data-patient-slot="slot_invite_follow_up"]').click();
    const created: string[] = [];
    page.on('request', (request) => {
      if (request.url().endsWith('/v1/bookings')) created.push(request.url());
    });
    await page.locator('#confirm-patient-booking').click();
    const unconfirmed = page.locator('#synthetic-confirmation-error');
    await expect(unconfirmed).toContainText('請勾選此項才能送出');
    await expect(page.locator('#synthetic-confirmation')).toBeFocused();
    await expect(page.locator('#patient-submit-status')).toContainText(
      '請先勾選資料保存的確認項目'
    );
    expect(created).toEqual([]);

    await page.locator('#synthetic-confirmation').check();
    await expect(unconfirmed).toBeHidden();
    await expect(page.locator('#patient-submit-status')).toHaveText('');
  });

  test('初診沒勾確認就送出，再改走回診：紅字留著，勾了才收掉', async ({
    page
  }) => {
    await openReturnInvite(page, {});
    await page.locator('#booking-management-close').click();
    await openPatientSlotStep(page);
    await page.locator('[data-patient-slot="slot_invite_initial"]').click();
    await page.locator('#confirm-patient-booking').click();
    const unconfirmed = page.locator('#synthetic-confirmation-error');
    await expect(unconfirmed).toBeVisible();

    await page.locator('#booking-management-open').click();
    await page.locator('[data-return-book]').click();
    await page.locator('[data-patient-slot="slot_invite_follow_up"]').click();
    await expect(page.locator('#booking-contact-summary')).toBeVisible();
    await expect(unconfirmed).toBeVisible();
    await page.locator('#synthetic-confirmation').check();
    await expect(unconfirmed).toHaveAttribute('hidden', '');
    await expect(unconfirmed).toHaveText('');
    await expect(page.locator('#patient-submit-status')).toHaveText('');
  });

  test('the follow-up button asks to verify again once the session is gone', async ({
    page
  }) => {
    await openReturnInvite(page, { maskedName: '王○傑' });
    await page.evaluate(() => sessionStorage.removeItem('itrs'));
    await page.locator('[data-return-book]').click();
    await expect(page.locator('#booking-lookup-status')).toContainText(
      '過太久了，請重新查詢'
    );
    await expect(page.locator('.booking-lookup-card')).toHaveCount(0);
    await expect(page.locator('#booking-management-dialog')).toBeVisible();
    await expect(page.locator('[data-booking-step="2"]')).toBeHidden();
  });

  // F-W12-36：第 1 步寫明要按哪裡；對話框標題跟著入口，每次打開都重設。2026-12-25 起
  // 「能做什麼」只寫在回診卡上一次，不再另外兩段說明。
  test('step one says which button to press and the dialog title follows its entry', async ({
    page
  }) => {
    await stubV1(page, { slots: [] });
    await page.goto('/booking?internalTestBooking=1');
    await expect(page.locator('[data-booking-type="follow_up"]')).toHaveText(
      /回診\s*約時間、改期或取消/
    );
    await expect(page.locator('#follow-up-choice-status')).toBeEmpty();
    const heading = page.locator('#booking-management-heading');
    await page.locator('[data-booking-type="follow_up"]').click();
    await expect(heading).toHaveText('確認回診身分');
    await expect(page.locator('#booking-lookup-status')).toContainText(
      '請輸入電話與生日，確認回診身分。'
    );
    await page.getByRole('button', { name: '關閉確認回診身分' }).click();
    await page.locator('#booking-management-open').click();
    await expect(heading).toHaveText('查詢／取消回診');
    await expect(
      page.getByRole('button', { name: '關閉查詢／取消回診' })
    ).toBeVisible();
  });

  test('verified return lookup books the follow-up without re-entering identity', async ({
    page
  }) => {
    const startsAt = upcomingIso(48);
    const posted = await stubV1(
      page,
      {
        slots: [
          {
            slotId: 'slot_follow_up_open',
            kind: 'follow_up',
            startsAt,
            available: true
          },
          {
            slotId: 'slot_initial_open',
            kind: 'initial',
            startsAt,
            available: true
          }
        ]
      },
      {
        appointmentId: 'appointment_follow_up_001',
        status: 'confirmed',
        startsAt
      },
      {},
      {
        returnLookup: {
          outcome: 'schedule',
          sessionId: 'return_session_test_001'
        }
      }
    );

    await page.goto('/booking?internalTestBooking=1');
    // 先替另一位客人填到一半的初診，再改用回診身分約。
    const summary = page.locator('#booking-contact-summary');
    await openPatientSlotStep(page);
    await page.locator('[data-patient-slot="slot_initial_open"]').click();
    await fillPatientCreateForm(page);
    await expect(page.locator('#patient-name')).toHaveValue('測試患者甲');
    await expect(summary).toBeHidden();
    await startVerifiedReturnBooking(page);
    await expect(page.locator('#patient-status')).toContainText(
      '已確認回診身分'
    );
    await expect(page.locator('#slot-choice-heading')).toBeFocused();
    await page.locator('[data-patient-slot="slot_follow_up_open"]').click();
    await expect(page.locator('#booking-confirmation-summary')).toContainText(
      '一森渼診所'
    );
    await expect(
      page.locator('#booking-confirmation-summary')
    ).not.toContainText('台北');
    await expect(summary).toBeVisible();
    await expect(summary).toContainText('已確認回診身分');
    await expect(page.locator('#patient-identity-section')).toBeHidden();
    await expect(page.locator('#patient-name')).toBeHidden();
    await expect(page.locator('#patient-phone')).toBeHidden();
    await page.locator('#synthetic-confirmation').check();
    await page.locator('#confirm-patient-booking').click();

    await expect(page.locator('#booking-result')).toContainText(
      /\d{4}年\d{1,2}月\d{1,2}日/
    );
    // 完成頁不寫另一位客人的姓名。
    await expect(page.locator('[data-booking-result]')).not.toContainText(
      '測試患者甲'
    );
    expect(posted.body).toMatchObject({
      slotId: 'slot_follow_up_open',
      serviceId: 'service_snoring',
      bookingKind: 'follow_up'
    });
    expect(posted.body).not.toHaveProperty('intake');
    expect(posted.createHeaders?.['x-return-session']).toBe(
      'return_session_test_001'
    );
  });

  for (const [actualStatus, statusText, canCancel] of [
    ['arrived', '已到診', false],
    ['cancellation_requested', '取消處理中', true]
  ] as const) {
    test(`existing return booking displays ${actualStatus} from verified details`, async ({
      page
    }) => {
      const startsAt = upcomingIso(48);
      const appointmentId = 'synthetic_existing_001';
      const posted = await stubV1(
        page,
        { slots: [] },
        'closed',
        {},
        {
          returnLookup: {
            outcome: 'existing',
            appointmentId,
            startsAt,
            sessionId: 'synthetic_return_001',
            maskedName: '王○傑'
          },
          getBooking: {
            appointmentId,
            startsAt,
            bookingKind: 'follow_up',
            slotId: 'synthetic_slot_001',
            status: actualStatus
          }
        }
      );
      const headers: Record<string, string>[] = [];
      await page.route(
        '**/v1/bookings/synthetic_existing_001',
        async (route) => {
          headers.push(route.request().headers());
          await route.fallback();
        }
      );
      await page.goto('/booking?internalTestBooking=1');
      await page.locator('[data-booking-type="follow_up"]').click();
      await page.locator('#booking-lookup-phone').fill('0912000001');
      await page.locator('#booking-lookup-birth-month').fill('01');
      await page.locator('#booking-lookup-birth-day').fill('15');
      await page.locator('#booking-lookup-form button[type="submit"]').click();
      await expect(page.locator('.booking-lookup-card')).toContainText(
        statusText
      );
      await expect(page.locator('.booking-lookup-card')).toContainText('王○傑');
      await expect(page.locator('[data-return-book]')).toHaveCount(0);
      expect(posted.query.path).toBe('/v1/bookings/synthetic_existing_001');
      expect(headers[0]?.['x-return-session']).toBe('synthetic_return_001');
      await expect(page.locator('[data-managed-cancel]')).toHaveCount(
        canCancel ? 1 : 0
      );
      await lookupAgain(page);
      await page.locator('#booking-lookup-birth-day').fill('');
      await page.locator('#booking-lookup-form button[type="submit"]').click();
      await expect(page.locator('.booking-lookup-card')).toHaveCount(0);
      expect(
        await page.evaluate(() => sessionStorage.getItem('itrs'))
      ).toBeNull();
    });
  }

  test('a 401 on confirmed return booking reopens identity verification', async ({
    page
  }) => {
    const posted = await stubV1(
      page,
      {
        slots: [
          {
            slotId: 'return_expired_slot',
            kind: 'follow_up',
            startsAt: upcomingIso(48),
            available: true
          },
          {
            slotId: 'initial_recovery_slot',
            kind: 'initial',
            startsAt: upcomingIso(72),
            available: true
          }
        ]
      },
      'closed',
      {},
      {
        returnLookup: {
          outcome: 'schedule',
          sessionId: 'return_expiring_fixture'
        }
      }
    );
    const headers: Record<string, string>[] = [];
    await page.route('**/v1/bookings', async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      headers.push(route.request().headers());
      await route.fulfill({
        status: 401,
        json: { error: { code: 'UNAUTHENTICATED' } }
      });
    });
    await page.goto('/booking?internalTestBooking=1');
    await page.locator('[data-booking-type="follow_up"]').click();
    await page.locator('#booking-lookup-phone').fill('0912000001');
    await page.locator('#booking-lookup-birth-month').fill('01');
    await page.locator('#booking-lookup-birth-day').fill('15');
    await page.locator('#booking-lookup-form button[type="submit"]').click();
    await page.locator('[data-return-book]').click();
    await page.locator('[data-patient-slot="return_expired_slot"]').click();
    await page.locator('#synthetic-confirmation').check();
    await page.locator('#confirm-patient-booking').click();
    await expect(page.locator('#patient-status')).toContainText(
      '過太久了，請重新查詢'
    );
    await expect(page.locator('[data-booking-step="1"]')).toBeVisible();
    await expect(page.locator('[data-booking-type="initial"]')).toBeEnabled();
    expect(
      await page.evaluate(() => sessionStorage.getItem('itrs'))
    ).toBeNull();
    expect(headers).toHaveLength(1);
    expect(headers[0]?.['x-return-session']).toBe('return_expiring_fixture');
    expect(posted.returnLookup.path).toBe('/v1/return-lookup');
  });

  for (const mutation of ['cancel', 'reschedule'] as const) {
    test(`a 401 on return ${mutation} clears the card but preserves the confirmed result`, async ({
      page
    }) => {
      const startsAt = upcomingIso(48);
      await stubV1(
        page,
        {
          slots: [
            {
              slotId: 'return_current_slot',
              kind: 'follow_up',
              startsAt,
              available: true
            },
            {
              slotId: 'return_later_slot',
              kind: 'follow_up',
              startsAt: upcomingIso(72),
              available: true
            }
          ]
        },
        {
          appointmentId: 'return_result_001',
          status: 'confirmed',
          startsAt
        },
        {},
        {
          returnLookup: {
            outcome: 'schedule',
            sessionId: 'return_session_test_001'
          }
        }
      );
      const sent: string[] = [];
      await page.route(
        `**/v1/bookings/return_result_001/${mutation}`,
        async (route) => {
          sent.push(route.request().headers()['x-return-session'] ?? '');
          await route.fulfill({
            status: 401,
            json: { error: { code: 'UNAUTHENTICATED' } }
          });
        }
      );
      await createVerifiedReturnBooking(page, 'return_current_slot');
      await openCreatedBookingManagement(page);
      if (mutation === 'reschedule')
        await pickRescheduleSlot(page, 'return_later_slot');
      else await page.locator('[data-managed-cancel]').click();
      await page
        .getByRole('button', {
          name: mutation === 'cancel' ? '確認取消' : '確認改期'
        })
        .click();
      await expect(page.locator('#booking-lookup-status')).toContainText(
        '過太久了，請重新查詢'
      );
      await expect(page.locator('#booking-lookup-phone')).toBeFocused();
      await expect(page.locator('.booking-lookup-card')).toHaveCount(0);
      await expect(page.locator('#booking-complete-heading')).toHaveText(
        '預約已建立'
      );
      expect(
        await page.evaluate(() => sessionStorage.getItem('itrs'))
      ).toBeNull();
      expect(sent).toEqual(['return_session_test_001']);
    });
  }

  test('pending create preserves the submitted flow and snapshot', async ({
    page
  }) => {
    const startsAt = upcomingIso(48);
    const posted = await stubV1(
      page,
      {
        slots: [
          {
            slotId: 'pending_initial_slot',
            kind: 'initial',
            startsAt,
            available: true
          }
        ]
      },
      {
        appointmentId: 'pending_booking_fixture',
        status: 'confirmed',
        startsAt
      }
    );
    let release!: () => void;
    let started!: () => void;
    const requestStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route('**/v1/bookings', async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      started();
      await pending;
      await route.fallback();
    });
    try {
      await page.goto('/booking?internalTestBooking=1');
      await openPatientSlotStep(page);
      await page.locator('[data-patient-slot="pending_initial_slot"]').click();
      await fillPatientCreateForm(page);
      await page.locator('#confirm-patient-booking').click();
      await requestStarted;
      await expect(page.locator('#patient-submit-status')).toContainText(
        '正在送出預約'
      );
      for (const selector of [
        '#booking-restart',
        '[data-booking-back="2"]',
        '#booking-management-open'
      ]) {
        const action = page.locator(selector);
        await expect(action).toHaveAttribute('aria-disabled', 'true');
        await action.focus();
        await action.press('Enter');
        await expect(page.locator('[data-booking-step="3"]')).toBeVisible();
        await expect(page.locator('#booking-management-dialog')).toBeHidden();
      }
      await expect(page.locator('#patient-name')).toBeDisabled();
      // web-patient-5：送出中按手機的返回，留在原地等結果。
      await page.goBack();
      await expect
        .poll(() => page.evaluate(() => history.state?.bookingDepth))
        .toBe(3);
      await expect(page.locator('[data-booking-step="3"]')).toBeVisible();
    } finally {
      release();
    }
    await expect(page.locator('#booking-complete-heading')).toHaveText(
      '預約已建立'
    );
    expect(posted.body).toMatchObject({
      bookingKind: 'initial',
      slotId: 'pending_initial_slot',
      intake: { name: '測試患者甲' }
    });
    await expect(page.locator('#booking-management-open')).not.toHaveAttribute(
      'aria-disabled',
      'true'
    );
  });

  test('an expired return session does not prevent anonymous booking', async ({
    page
  }) => {
    await stubV1(
      page,
      {
        slots: [
          {
            slotId: 'synthetic_initial_001',
            kind: 'initial',
            startsAt: upcomingIso(48),
            available: true
          }
        ]
      },
      'closed',
      {},
      { readFailures: { bookings: 401 } }
    );
    await page.addInitScript(() =>
      sessionStorage.setItem('itrs', 'synthetic_expired_001')
    );
    await page.goto('/booking?internalTestBooking=1');
    await expect(page.locator('#patient-status')).toContainText(
      '過太久了，請重新查詢'
    );
    expect(
      await page.evaluate(() => sessionStorage.getItem('itrs'))
    ).toBeNull();
    await expect(page.locator('[data-booking-type="initial"]')).toBeEnabled();
    await expect(page.locator('[data-booking-type="follow_up"]')).toBeEnabled();
    await openPatientSlotStep(page);
    await expect(
      page.locator('[data-patient-slot="synthetic_initial_001"]')
    ).toBeVisible();
  });

  test('restart after return booking isolates the next initial intake', async ({
    page
  }) => {
    const startsAt = upcomingIso(48);
    const posted = await stubV1(
      page,
      {
        slots: [
          {
            slotId: 'slot_return_001',
            kind: 'follow_up',
            startsAt,
            available: true
          },
          {
            slotId: 'slot_initial_002',
            kind: 'initial',
            startsAt,
            available: true
          }
        ]
      },
      {
        appointmentId: 'appointment_synthetic_001',
        status: 'confirmed',
        startsAt
      },
      {},
      {
        returnLookup: { outcome: 'schedule', sessionId: 'synthetic_return_001' }
      }
    );
    await page.goto('/booking?internalTestBooking=1');
    await startVerifiedReturnBooking(page);
    await expect(page.locator('#patient-status')).toContainText(
      '已確認回診身分'
    );
    await page.locator('[data-patient-slot="slot_return_001"]').click();
    await page.locator('#synthetic-confirmation').check();
    await page.locator('#confirm-patient-booking').click();
    await expect(page.locator('#booking-result')).toContainText(
      /\d{4}年\d{1,2}月\d{1,2}日/
    );
    expect(posted.createHeaders?.['x-return-session']).toBe(
      'synthetic_return_001'
    );

    await page.locator('#book-another').click();
    expect(
      await page.evaluate(() => sessionStorage.getItem('itrs'))
    ).toBeNull();
    await expect(page.locator('[data-booking-type="initial"]')).toBeEnabled();
    await openPatientSlotStep(page);
    await page.locator('[data-patient-slot="slot_initial_002"]').click();
    await fillPatientCreateForm(page);
    await page.locator('#patient-name').fill('合成初診乙');
    await page.locator('#confirm-patient-booking').click();
    await expect(page.locator('#booking-result')).toContainText(
      /\d{4}年\d{1,2}月\d{1,2}日/
    );
    expect(posted.body).toMatchObject({
      bookingKind: 'initial',
      intake: { name: '合成初診乙' }
    });
    expect(posted.createHeaders).not.toHaveProperty('x-return-session');
  });

  test('same-tab staff navigation does not inherit return-patient credentials', async ({
    page
  }) => {
    const observed: Array<Record<string, string>> = [];
    await stubV1(
      page,
      { slots: [] },
      'closed',
      {},
      {
        returnLookup: { outcome: 'schedule', sessionId: 'synthetic_return_001' }
      }
    );
    await page.goto('/booking?internalTestBooking=1');
    await startVerifiedReturnBooking(page);
    await expect(page.locator('#patient-status')).toContainText(
      '已確認回診身分'
    );
    expect(await page.evaluate(() => sessionStorage.getItem('itrs'))).toBe(
      'synthetic_return_001'
    );
    await page.route('**/v1/**', async (route) => {
      observed.push(route.request().headers());
      await route.fallback();
    });
    await login(page, 'admin', { path: '/staff?internalTestBooking=1' });
    await expect.poll(() => observed.length).toBeGreaterThan(0);
    expect(
      await page.evaluate(() => sessionStorage.getItem('itrs'))
    ).toBeNull();
    expect(
      observed.every((headers) => headers['x-return-session'] === undefined)
    ).toBe(true);
  });

  test('opt-in staff publish posts /v1/schedule/publish without patient fields', async ({
    page
  }) => {
    const posted = await stubV1(
      page,
      {
        slots: [
          {
            slotId: 'slot_overlay_open',
            kind: 'initial',
            startsAt: upcomingIso(48),
            available: true
          }
        ]
      },
      'closed',
      {},
      {
        publish: {
          publishedVersion: 2,
          publishedAt: '2030-01-02T04:00:00.000Z',
          schedule: { timeZone: 'Asia/Taipei' }
        }
      }
    );

    // When the submit click first finds the form still moving after the app's
    // own smooth scroll, Playwright retries with element.scrollIntoView(),
    // which WebKit then animates; mouseup lands after the button has moved, so
    // the form never submits. Reduced motion makes the app's scrolls instant.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await login(page, 'admin', {
      fresh: true,
      path: '/staff?internalTestBooking=1',
      awaitBoot: true
    });
    await page.evaluate(() => {
      window.location.hash = 'schedule-section';
    });
    await expect(page.locator('#date-exception-form')).toBeVisible();
    await page.locator('#exception-date').fill('2030-12-31');
    await page.locator('#exception-kind').selectOption('closed');
    await page.locator('#date-exception-form button[type="submit"]').click();
    await expect(page.locator('#date-exception-form-status')).toContainText(
      '這一天加好了'
    );
    await expect(page.locator('#publish-schedule')).toBeEnabled();
    await page.locator('#publish-schedule').click();
    await page.getByRole('button', { name: '發布營業時間' }).click();

    await expect(page.locator('#schedule-toolbar-status')).toContainText(
      '營業時間已發布'
    );
    expect(posted.publish.path).toBe('/v1/schedule/publish');
    expect(posted.publish.body).toMatchObject({
      expectedVersion: expect.any(Number),
      schedule: expect.any(Object)
    });
    expect(posted.publish.body).not.toHaveProperty('patient');
    expect(posted.publish.body?.idempotencyKey).toEqual(
      expect.stringMatching(/^.{16,}$/)
    );
  });

  // N-3：另一位主管發布新版、這一頁的草稿被改成新版時，晶片要用提示色，
  // 不可因為 draftDirty=false 就顯示成綠色「一致」。
  for (const viewport of [
    { width: 320, height: 640 },
    { width: 390, height: 664 },
    { width: 1280, height: 800 }
  ]) {
    test(`schedule chip warns when another manager published a newer version (${viewport.width}px)`, async ({
      page
    }) => {
      await page.setViewportSize(viewport);
      await stubV1(page, { slots: [] }, 'closed');
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await login(page, 'admin', {
        fresh: true,
        path: '/staff?internalTestBooking=1',
        awaitBoot: true
      });
      await page.evaluate(() => {
        window.location.hash = 'schedule-section';
      });
      await expect(page.locator('#date-exception-form')).toBeVisible();
      await page.locator('#exception-date').fill('2030-12-31');
      await page.locator('#exception-kind').selectOption('closed');
      await page.locator('#date-exception-form button[type="submit"]').click();
      const chip = page.locator('#schedule-draft-status');
      await expect(chip).toHaveText('有還沒發布的修改');

      // 衝突提示只出現一次（下一次重讀就回到一般狀態）。只回一次新版，之後的
      // 背景重讀一律停在路上，斷言前不會有重讀把提示洗掉。
      let conflictServed = false;
      await page.route('**/v1/schedule', async (route) => {
        if (conflictServed) return;
        conflictServed = true;
        await route.fulfill({
          json: {
            publishedVersion: 2,
            publishedAt: '2030-01-02T00:00:00.000Z',
            schedule: {
              ...initialState().schedule,
              dateExceptions: [{ date: '2030-12-25', kind: 'closed' }]
            }
          }
        });
      });
      // 讀慢一點，讓下面的重按落在讀到一半的時候：那一次讀到的提示不能被丟掉。
      await page.route('**/v1/bookings?*', async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        await route.fallback();
      });
      // 存草稿後的背景重讀若還沒讀伺服器版本，就是它拿到新版；若已讀過舊版，
      // 重新整理會開新的一次。重按到讀到新版為止，之後的重讀都卡住不會套用。
      await expect(async () => {
        await page.evaluate(() =>
          document.getElementById('sync-refresh')?.click()
        );
        await page.waitForTimeout(150);
        await page.evaluate(() =>
          document.getElementById('sync-refresh')?.click()
        );
        await expect(chip).toHaveText('已改為其他主管發布的新版', {
          timeout: 1_000
        });
      }).toPass();
      await expect(chip).not.toHaveClass(/is-available/);
      await expect(chip).toHaveClass(/status-cancellation_requested/);
      await expect(page.locator('#publish-schedule')).toBeDisabled();
      await page.unrouteAll({ behavior: 'ignoreErrors' });
    });
  }

  test('opt-in staff follow-up posts /v1/bookings/:id/follow-up without clinical extras', async ({
    page
  }) => {
    const startsAt = clinicDayIso('14:00');
    const endsAt = clinicDayIso('14:30');
    const posted = await stubV1(
      page,
      {
        slots: [
          {
            slotId: 'slot_overlay_open',
            kind: 'initial',
            startsAt,
            available: true
          },
          {
            slotId: 'slot_20300102_1215',
            kind: 'follow_up',
            startsAt: '2030-01-02T04:15:00.000Z',
            available: true
          }
        ]
      },
      {
        appointmentId: 'appointment_api_001',
        status: 'confirmed',
        startsAt,
        endsAt
      },
      {
        arrive: {
          appointmentId: 'appointment_api_001',
          status: 'arrived',
          startsAt,
          endsAt
        },
        complete: {
          appointmentId: 'appointment_api_001',
          status: 'completed',
          startsAt,
          endsAt
        },
        followUp: {
          appointmentId: 'appointment_api_001',
          decision: 'required',
          dueAt: '2030-01-02T04:15:00.000Z'
        }
      }
    );

    await login(page, 'admin', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await fillStaffOptInCreateForm(page, 'slot_overlay_open');
    await showAllAppointments(page);
    const card = page.locator('[data-appointment-card="appointment_api_001"]');
    // 到診只能在預約當天記（VISIT-TRANSITION-TIMING-2026-12-02）。
    await setWorkbenchTime(page, Date.parse(startsAt) + 60_000);
    await openCard(card);
    await card.locator('[data-appointment-action="arrive"]').click();
    await page.getByRole('button', { name: '確認到診' }).click();
    await expect(page.locator('#status')).toContainText('已記錄到診');
    await card.locator('[data-appointment-action="complete"]').click();
    await page.locator('.confirm-dialog button.button-primary').click();
    await expect(page.locator('#status')).toContainText('看診已完成');

    const form = page.locator('[data-follow-up-form="appointment_api_001"]');
    await expect(form).toBeVisible();
    for (const name of [
      'medicalRecordNumber',
      'tags',
      'certificateCopies',
      'noteText'
    ])
      await expect(form.locator(`[name="${name}"]`).first()).toBeHidden();
    await form.locator('select[name="status"]').selectOption('required');
    await form.getByRole('button', { name: '儲存回診指示' }).click();

    await expect(page.locator('#status')).toContainText('回診指示已登錄');
    expect(posted.followUp.path).toBe(
      '/v1/bookings/appointment_api_001/follow-up'
    );
    expect(posted.followUp.body).toMatchObject({
      decision: 'required'
    });
    expect(posted.followUp.body).not.toHaveProperty('dueDate');
    expect(posted.followUp.body).not.toHaveProperty('dueTime');
    expect(posted.followUp.body).not.toHaveProperty('patient');
    expect(posted.followUp.body).not.toHaveProperty('tags');
    expect(posted.followUp.body).not.toHaveProperty('noteText');
    expect(posted.followUp.body).not.toHaveProperty('certificateCopies');
    expect(posted.followUp.body).not.toHaveProperty('medicalRecordNumber');
    expect(posted.followUp.body).not.toHaveProperty('managerId');
    expect(posted.followUp.body?.idempotencyKey).toEqual(
      expect.stringMatching(/^.{16,}$/)
    );
    await expect(
      page.locator('[data-follow-up-form="appointment_api_001"]')
    ).toHaveCount(0);
  });

  test('opt-in staff follow-up does not succeed locally when /v1 follow-up is closed', async ({
    page
  }) => {
    const startsAt = clinicDayIso('14:00');
    const endsAt = clinicDayIso('14:30');
    await stubV1(
      page,
      {
        slots: [
          {
            slotId: 'slot_overlay_open',
            kind: 'initial',
            startsAt,
            available: true
          }
        ]
      },
      {
        appointmentId: 'appointment_api_001',
        status: 'confirmed',
        startsAt,
        endsAt
      },
      {
        arrive: {
          appointmentId: 'appointment_api_001',
          status: 'arrived',
          startsAt,
          endsAt
        },
        complete: {
          appointmentId: 'appointment_api_001',
          status: 'completed',
          startsAt,
          endsAt
        },
        followUp: 'closed'
      }
    );

    await login(page, 'admin', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await fillStaffOptInCreateForm(page, 'slot_overlay_open');
    await showAllAppointments(page);
    const card = page.locator('[data-appointment-card="appointment_api_001"]');
    // 到診只能在預約當天記（VISIT-TRANSITION-TIMING-2026-12-02）。
    await setWorkbenchTime(page, Date.parse(startsAt) + 60_000);
    await openCard(card);
    await card.locator('[data-appointment-action="arrive"]').click();
    await page.getByRole('button', { name: '確認到診' }).click();
    await expect(page.locator('#status')).toContainText('已記錄到診');
    await card.locator('[data-appointment-action="complete"]').click();
    await page.locator('.confirm-dialog button.button-primary').click();
    await expect(page.locator('#status')).toContainText('看診已完成');

    const form = page.locator('[data-follow-up-form="appointment_api_001"]');
    await expect(form).toBeVisible();
    await form.locator('select[name="status"]').selectOption('required');
    await form.getByRole('button', { name: '儲存回診指示' }).click();

    await expect(page.locator('#status')).toContainText(
      '服務暫時無法使用，請稍後再試。'
    );
    await expect(form).toBeVisible();
  });

  test('opt-in staff delete posts /v1/bookings/:id/delete with a closed reason', async ({
    page
  }) => {
    const startsAt = upcomingIso(48);
    const endsAt = upcomingIso(48.5);
    const posted = await stubV1(
      page,
      {
        slots: [
          {
            slotId: 'slot_overlay_open',
            kind: 'initial',
            startsAt,
            available: true
          }
        ]
      },
      {
        appointmentId: 'appointment_api_001',
        status: 'confirmed',
        startsAt,
        endsAt
      },
      {
        delete: {
          appointmentId: 'appointment_api_001',
          deleted: true,
          auditEventId: 'audit_appointment_api_001_deleted_key'
        }
      }
    );

    await login(page, 'admin', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await fillStaffOptInCreateForm(page, 'slot_overlay_open');
    await showAllAppointments(page);
    const card = page.locator('[data-appointment-card="appointment_api_001"]');
    await openCard(card);
    await clickDelete(card);
    await expect(page.locator('.confirm-dialog')).not.toContainText('回診');
    await page
      .locator('.confirm-dialog-reason select')
      .selectOption('created_in_error');
    await page.locator('.confirm-dialog-actions .button-danger').click();

    await expect(page.locator('#status')).toContainText('已刪除');
    expect(posted.delete.path).toBe('/v1/bookings/appointment_api_001/delete');
    expect(posted.delete.body).toMatchObject({
      reasonCode: 'created_in_error'
    });
    expect(posted.delete.body).not.toHaveProperty('patient');
    expect(posted.delete.body).not.toHaveProperty('authorizationSecret');
    expect(posted.delete.body?.idempotencyKey).toEqual(
      expect.stringMatching(/^.{16,}$/)
    );
  });

  test('opt-in staff delete does not succeed locally when /v1 delete is closed', async ({
    page
  }) => {
    const startsAt = upcomingIso(48);
    const endsAt = upcomingIso(48.5);
    await stubV1(
      page,
      {
        slots: [
          {
            slotId: 'slot_overlay_open',
            kind: 'initial',
            startsAt,
            available: true
          }
        ]
      },
      {
        appointmentId: 'appointment_api_001',
        status: 'confirmed',
        startsAt,
        endsAt
      },
      { delete: 'closed' }
    );

    await login(page, 'admin', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await fillStaffOptInCreateForm(page, 'slot_overlay_open');
    await showAllAppointments(page);
    const card = page.locator('[data-appointment-card="appointment_api_001"]');
    await openCard(card);
    await clickDelete(card);
    await page
      .locator('.confirm-dialog-reason select')
      .selectOption('created_in_error');
    await page.locator('.confirm-dialog-actions .button-danger').click();

    await expect(page.locator('#status')).toContainText(
      '服務暫時無法使用，請稍後再試。'
    );
    await expect(card).toBeVisible();
  });

  // STAFF-STEP-UP-2026-12-17：線上刪除預約要確認是本人。
  test.describe('線上刪除預約要確認身分', () => {
    const ID = 'appointment_online_delete_001';

    type ReauthWindow = Window & {
      __pressing?: boolean;
      __reauths?: { inPress: boolean }[];
    };

    /** 已登入的主管打開刪除確認框，選好理由，還沒按確認。 */
    async function openDeletion(
      page: Page,
      stepUpMode: 'firebase' | 'server' | null,
      reauth: Record<string, string> = { idToken: 'synthetic-fresh-token' }
    ) {
      const rows: ContractBooking[] = [
        {
          appointmentId: ID,
          status: 'confirmed',
          startsAt: upcomingIso(48),
          endsAt: upcomingIso(48.5),
          bookingKind: 'initial',
          slotId: 'slot_overlay_open',
          patientId: 'patient_opaque_delete_001'
        }
      ];
      const posted = await stubV1(
        page,
        { slots: [] },
        'closed',
        {
          delete: {
            appointmentId: ID,
            deleted: true,
            auditEventId: 'audit_online_delete_001'
          }
        },
        { listBookings: () => rows, stepUpMode }
      );
      await page.route('**/v1/calendar-session/*', (route) =>
        route.fulfill({
          json: route.request().url().endsWith('/me')
            ? { actorId: 'opaque_delete_manager', actorRole: 'manager' }
            : {
                apiKey: 'test-api-key',
                authDomain: 'example.invalid',
                projectId: 'test-project',
                appId: 'test-app-id'
              }
        })
      );
      await suppressDailyNotice(page);
      await page.addInitScript((answer) => {
        sessionStorage.setItem('calPilotCsrf', 'csrf_test_token');
        sessionStorage.setItem('calPilotRole', 'manager');
        const w = window as ReauthWindow;
        w.__reauths = [];
        // 瀏覽器只在按下的當下准許開視窗：記下是不是同一口氣要求的。
        window.addEventListener(
          'click',
          () => {
            w.__pressing = true;
            setTimeout(() => (w.__pressing = false), 0);
          },
          { capture: true }
        );
        // Google 重新登入：不開真的視窗，照指定的結果回答。
        window.addEventListener(
          'beauessence:reauth-request',
          (event) => {
            event.stopImmediatePropagation();
            w.__reauths!.push({ inPress: w.__pressing === true });
            const { requestId } = (event as CustomEvent<{ requestId: string }>)
              .detail;
            window.dispatchEvent(
              new CustomEvent('beauessence:reauth-result', {
                detail: { requestId, ...answer }
              })
            );
          },
          { capture: true }
        );
      }, reauth);
      const modeRead = page.waitForResponse('**/v1/staff-step-up');
      await page.goto('/staff?internalTestBooking=1#appointments-section');
      await showAllAppointments(page);
      const card = page.locator(`[data-appointment-card="${ID}"]`);
      await openCard(card);
      await clickDelete(card);
      const dialog = page.locator('.confirm-dialog');
      await dialog
        .locator('.confirm-dialog-reason select')
        .selectOption('created_in_error');
      await modeRead;
      return {
        rows,
        posted,
        card,
        confirm: dialog.locator('.confirm-dialog-actions .button-danger'),
        reauths: () => page.evaluate(() => (window as ReauthWindow).__reauths)
      };
    }

    test('舊模式：按下確認的當下才重新登入，憑證只放在標頭', async ({
      page
    }) => {
      const view = await openDeletion(page, 'firebase');
      // 打開確認框時只準備，不要求登入，也不送出。
      expect(await view.reauths()).toEqual([]);
      expect(view.posted.delete.path).toBeUndefined();

      view.rows.length = 0;
      await view.confirm.click();

      await expect(page.locator('#status')).toContainText('已刪除');
      expect(await view.reauths()).toEqual([{ inPress: true }]);
      expect(view.posted.delete.headers?.['x-reauth-id-token']).toBe(
        'synthetic-fresh-token'
      );
      expect(JSON.stringify(view.posted.delete.body)).not.toContain(
        'synthetic-fresh-token'
      );
    });

    test('舊模式：重新登入沒完成就不送出，預約還在', async ({ page }) => {
      const view = await openDeletion(page, 'firebase', {
        error: '重新登入已取消'
      });
      await view.confirm.click();
      await expect(page.locator('#status')).toContainText(
        '未刪除：重新登入已取消'
      );
      expect(view.posted.delete.path).toBeUndefined();
      await expect(view.card).toBeVisible();
    });

    test('新模式：不要求重新登入，直接交給伺服器判斷', async ({ page }) => {
      const view = await openDeletion(page, 'server');
      view.rows.length = 0;
      await view.confirm.click();
      await expect(page.locator('#status')).toContainText('已刪除');
      expect(await view.reauths()).toEqual([]);
      expect(view.posted.delete.headers).not.toHaveProperty(
        'x-reauth-id-token'
      );
    });

    test('查不到要用哪一種：不送出，並說明', async ({ page }) => {
      const view = await openDeletion(page, null);
      await view.confirm.click();
      await expect(page.locator('#status')).toContainText(
        '未刪除：現在查不到要怎麼確認是你本人。請稍後再試一次。'
      );
      expect(await view.reauths()).toEqual([]);
      expect(view.posted.delete.path).toBeUndefined();
      await expect(view.card).toBeVisible();
    });
  });

  test('online supervisor panels hide browser-only controls and say why', async ({
    page
  }) => {
    await stubV1(page, { slots: [] }, 'closed', {}, { listBookings: () => [] });
    await login(page, 'admin', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    for (const id of ['#account-form', '#delegation-form', '#maintenance-form'])
      await expect(page.locator(id)).toBeHidden();
    await expect(
      page.locator('#accounts-section .section-description').first()
    ).toHaveText(
      '在這裡新增、改名或停用諮詢師。要停用員工帳號，請找系統管理者。'
    );
    await expect(
      page.locator('#communications-section .section-description').first()
    ).toContainText('維護時間由系統管理者設定，這裡不能改。');
    await expect(
      page.locator('#audit-section .section-description').first()
    ).toContainText('稽核紀錄存在伺服器，這裡不列出');
  });

  // 公告表單線上打開：存草稿、發布、版本不符、離線都有訊息；櫃台看不到也不發請求。
  async function openOnlineAnnouncement(
    page: Page,
    role: 'admin' | 'front',
    handler: (route: import('@playwright/test').Route) => Promise<void>
  ) {
    await stubV1(page, { slots: [] }, 'closed', {}, { listBookings: () => [] });
    await page.route('**/v1/announcement**', handler);
    await login(page, role, {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await page.evaluate(() => {
      window.location.hash = 'communications-section';
    });
  }

  test('a publish refused for booked times lists them and says to move or cancel first', async ({
    page
  }) => {
    await stubV1(page, { slots: [] }, 'closed', {}, { listBookings: () => [] });
    await page.route('**/v1/schedule/publish', (route) =>
      route.fulfill({
        status: 409,
        json: {
          error: {
            code: 'CONFLICT',
            reason: 'SCHEDULE_ORPHANS_APPOINTMENTS',
            message:
              '有 1 筆預約落在要關閉的時段（12/31 14:00），已到診的請先按完成，其他請先改期或取消。'
          }
        }
      })
    );
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await login(page, 'admin', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await page.evaluate(() => {
      window.location.hash = 'schedule-section';
    });
    await page.locator('#exception-date').fill('2030-12-31');
    await page.locator('#date-exception-form button[type="submit"]').click();
    await expect(page.locator('#publish-schedule')).toBeEnabled();
    await page.locator('#publish-schedule').click();
    await page.getByRole('button', { name: '發布營業時間' }).click();
    // 怎麼處理只照伺服器說的寫一次：已到診的不能改期，不能先叫人改期或取消。
    await expect(page.locator('#schedule-publish-blocked')).toHaveText(
      '還不能發布：有客人約在要關掉的時段。有 1 筆預約落在要關閉的時段（12/31 14:00），已到診的請先按完成，其他請先改期或取消。'
    );
    await expect(page.locator('#schedule-publish-blocked')).toContainText(
      '12/31 14:00'
    );
  });

  test('online supervisor saves the announcement as draft and as published', async ({
    page
  }) => {
    const puts: Record<string, unknown>[] = [];
    await openOnlineAnnouncement(page, 'admin', async (route) => {
      const request = route.request();
      if (request.method() === 'GET')
        return route.fulfill({
          json: {
            status: 'draft',
            title: '',
            body: '',
            revision: 0,
            updatedAt: null
          }
        });
      const body = request.postDataJSON() as Record<string, unknown>;
      puts.push(body);
      return route.fulfill({
        json: {
          ...body,
          revision: (body.expectedRevision as number) + 1,
          updatedAt: null
        }
      });
    });
    await expect(page.locator('#announcement-form')).toBeVisible();
    await expect(page.locator('#maintenance-form')).toBeHidden();
    await expect(page.locator('#announcement-form')).toContainText(
      '不要寫客人的姓名電話，也不要寫療效或優惠。'
    );
    await page.locator('#announcement-status').selectOption('draft');
    await page.locator('#announcement-title').fill('合成休診通知');
    await page.locator('#announcement-body').fill('合成內容。');
    await expect(page.locator('#announcement-preview')).toContainText(
      '草稿，客人看不到。'
    );
    await page.locator('#announcement-form button[type="submit"]').click();
    await expect(page.locator('#announcement-form-status')).toContainText(
      '草稿'
    );
    await page.locator('#announcement-status').selectOption('published');
    await expect(page.locator('#announcement-preview')).toContainText(
      '合成休診通知'
    );
    await page.locator('#announcement-form button[type="submit"]').click();
    await expect(page.locator('#announcement-form-status')).toContainText(
      '客人看得到了'
    );
    expect(puts.map((body) => [body.expectedRevision, body.status])).toEqual([
      [0, 'draft'],
      [1, 'published']
    ]);
  });

  // 別人先存過：欄位留著他打的字，別人那一版唯讀顯示，再存帶新版本與新的鍵。
  test('a conflict keeps what I typed, shows theirs, and resaves with the new revision', async ({
    page
  }) => {
    const puts: Array<Record<string, unknown>> = [];
    await openOnlineAnnouncement(page, 'admin', async (route) => {
      const method = route.request().method();
      if (method === 'GET')
        return route.fulfill({
          json: {
            status: 'published',
            title: puts.length === 0 ? '舊' : '別人寫的',
            body: puts.length === 0 ? '舊' : '第一行\n第二行',
            revision: puts.length === 0 ? 2 : 7,
            updatedAt: null
          }
        });
      puts.push(route.request().postDataJSON());
      if (puts.length === 1)
        return route.fulfill({
          status: 409,
          json: { error: { code: 'CONFLICT' } }
        });
      return route.fulfill({
        json: {
          ...puts[1],
          status: 'published',
          revision: 8,
          updatedAt: null
        }
      });
    });
    await expect(page.locator('#announcement-title')).toHaveValue('舊');
    await page.locator('#announcement-title').fill('我寫的');
    await page.locator('#announcement-body').fill('我的內文');
    await page.locator('#announcement-form button[type="submit"]').click();
    await expect(page.locator('#announcement-form-status')).toContainText(
      '你寫的還在'
    );
    await expect(page.locator('#announcement-title')).toHaveValue('我寫的');
    await expect(page.locator('#announcement-body')).toHaveValue('我的內文');
    const theirs = page.locator('#announcement-theirs');
    await expect(theirs).toContainText('別人寫的');
    await expect(theirs.locator('p')).toHaveCount(2);
    await page.locator('#announcement-form button[type="submit"]').click();
    await expect(page.locator('#announcement-form-status')).toContainText(
      '公告已儲存'
    );
    await expect(theirs).toBeHidden();
    expect(puts[1]?.expectedRevision).toBe(7);
    expect(puts[1]?.title).toBe('我寫的');
    expect(puts[1]?.idempotencyKey).not.toBe(puts[0]?.idempotencyKey);
  });

  test('use theirs replaces the fields and closes the block', async ({
    page
  }) => {
    let puts = 0;
    await openOnlineAnnouncement(page, 'admin', async (route) => {
      if (route.request().method() === 'GET')
        return route.fulfill({
          json: {
            status: 'draft',
            title: puts === 0 ? '舊' : '別人寫的',
            body: 'x',
            revision: puts === 0 ? 2 : 7,
            updatedAt: null
          }
        });
      puts += 1;
      return route.fulfill({
        status: 409,
        json: { error: { code: 'CONFLICT' } }
      });
    });
    await expect(page.locator('#announcement-title')).toHaveValue('舊');
    await page.locator('#announcement-title').fill('我寫的');
    await page.locator('#announcement-form button[type="submit"]').click();
    await expect(page.locator('#announcement-theirs')).toBeVisible();
    await page.getByRole('button', { name: '改用這一版' }).click();
    await expect(page.locator('#announcement-title')).toHaveValue('別人寫的');
    await expect(page.locator('#announcement-theirs')).toBeHidden();
  });

  // #864 r1-web-12
  test('公告還在讀的時候就打的字不會被蓋掉，存著的那一份放在下面', async ({
    page
  }) => {
    let answer!: () => void;
    const held = new Promise<void>((resolve) => (answer = resolve));
    await openOnlineAnnouncement(page, 'admin', async (route) => {
      await held;
      await route.fulfill({
        json: {
          status: 'draft',
          title: '年節休診',
          body: '初五開診',
          revision: 2,
          updatedAt: null
        }
      });
    });
    await page.locator('#announcement-title').fill('颱風停診');
    answer();
    const saved = page.locator('#announcement-theirs');
    await expect(saved).toContainText('原本存著的公告');
    await expect(saved).toContainText('年節休診');
    await expect(page.locator('#announcement-title')).toHaveValue('颱風停診');
    await expect(
      page.locator('#announcement-form button[type="submit"]').first()
    ).toBeEnabled();
  });

  test('公告第一次讀不到，先打了字再讀到：打的字也不會被蓋掉', async ({
    page
  }) => {
    let down = true;
    await openOnlineAnnouncement(page, 'admin', (route) =>
      down
        ? route.fulfill({
            status: 503,
            json: { error: { code: 'SERVICE_UNAVAILABLE' } }
          })
        : route.fulfill({
            json: {
              status: 'draft',
              title: '年節休診',
              body: '初五開診',
              revision: 2,
              updatedAt: null
            }
          })
    );
    await expect(page.locator('#announcement-form-status')).toContainText(
      '公告暫時讀不到'
    );
    await page.locator('#announcement-title').fill('颱風停診');
    down = false;
    // 離開這一頁再回來就會重讀。
    for (const hash of ['overview', 'communications-section']) {
      await page.evaluate((id) => (window.location.hash = id), hash);
      await expect(page.locator(`#${hash}`)).toBeVisible();
    }
    const saved = page.locator('#announcement-theirs');
    await expect(saved).toContainText('年節休診');
    await expect(page.locator('#announcement-title')).toHaveValue('颱風停診');
  });

  test('a conflict whose latest cannot be read still keeps my text', async ({
    page
  }) => {
    let puts = 0;
    await openOnlineAnnouncement(page, 'admin', async (route) => {
      if (route.request().method() === 'GET')
        return puts === 0
          ? route.fulfill({
              json: {
                status: 'draft',
                title: '舊',
                body: 'x',
                revision: 2,
                updatedAt: null
              }
            })
          : route.fulfill({ status: 500, json: { error: { code: 'X' } } });
      puts += 1;
      return route.fulfill({
        status: 409,
        json: { error: { code: 'CONFLICT' } }
      });
    });
    await expect(page.locator('#announcement-title')).toHaveValue('舊');
    await page.locator('#announcement-title').fill('我寫的');
    await page.locator('#announcement-form button[type="submit"]').click();
    await expect(page.locator('#announcement-form-status')).toContainText(
      '現在讀不到最新內容'
    );
    await expect(page.locator('#announcement-title')).toHaveValue('我寫的');
  });

  test("a save answered with someone else's content is not called saved and keeps my text", async ({
    page
  }) => {
    await openOnlineAnnouncement(page, 'admin', async (route) => {
      if (route.request().method() === 'GET')
        return route.fulfill({
          json: {
            status: 'draft',
            title: 'a',
            body: 'b',
            revision: 0,
            updatedAt: null
          }
        });
      return route.fulfill({
        json: {
          status: 'published',
          title: '別人寫的',
          body: 'c',
          revision: 5,
          updatedAt: null
        }
      });
    });
    await expect(page.locator('#announcement-title')).toHaveValue('a');
    await page.locator('#announcement-form button[type="submit"]').click();
    await expect(page.locator('#announcement-form-status')).toContainText(
      '你寫的還在'
    );
    await expect(page.locator('#announcement-form-status')).not.toContainText(
      '已儲存'
    );
    await expect(page.locator('#announcement-title')).toHaveValue('a');
    await expect(page.locator('#announcement-theirs')).toContainText(
      '別人寫的'
    );
  });

  test('text the server would refuse is explained before sending', async ({
    page
  }) => {
    let puts = 0;
    let loaded = false;
    await openOnlineAnnouncement(page, 'admin', async (route) => {
      if (route.request().method() === 'PUT') puts += 1;
      else loaded = true;
      return route.fulfill({
        json: {
          status: 'draft',
          title: '',
          body: '',
          revision: 0,
          updatedAt: null
        }
      });
    });
    // 草稿讀回來之前欄位會被覆蓋：等讀完（按鈕在讀取期間是停用的）。
    await expect.poll(() => loaded).toBe(true);
    await expect(
      page.locator('#announcement-form button[type="submit"]')
    ).toBeEnabled();
    await page.locator('#announcement-title').fill('休診 😀');
    await page.locator('#announcement-body').fill('內容');
    await page.locator('#announcement-form button[type="submit"]').click();
    await expect(page.locator('#announcement-form-status')).toContainText(
      '表情符號'
    );
    expect(puts).toBe(0);
  });

  test('an offline announcement save says the network is down', async ({
    page
  }) => {
    await openOnlineAnnouncement(page, 'admin', async (route) => {
      if (route.request().method() === 'GET')
        return route.fulfill({
          json: {
            status: 'draft',
            title: 'x',
            body: 'y',
            revision: 0,
            updatedAt: null
          }
        });
      return route.abort('internetdisconnected');
    });
    await expect(page.locator('#announcement-title')).toHaveValue('x');
    await page.locator('#announcement-form button[type="submit"]').click();
    await expect(page.locator('#announcement-form-status')).toContainText(
      /沒有網路連線|目前無法連線/
    );
  });

  test('online front desk never sees the announcement form or asks for it', async ({
    page
  }) => {
    let asked = 0;
    await openOnlineAnnouncement(page, 'front', async (route) => {
      asked += 1;
      await route.abort();
    });
    await expect(page.locator('#announcement-form')).toBeHidden();
    await page.waitForTimeout(500);
    expect(asked).toBe(0);
  });

  test('online front desk never sees the delete action', async ({ page }) => {
    const startsAt = upcomingIso(48);
    const row = {
      appointmentId: 'appointment_online_fd_001',
      status: 'confirmed' as const,
      startsAt,
      endsAt: upcomingIso(48.5),
      bookingKind: 'initial' as const,
      slotId: 'slot_overlay_open',
      patientId: 'patient_opaque_fd_001'
    };
    await stubV1(
      page,
      { slots: [] },
      'closed',
      {},
      { listBookings: () => [row] }
    );
    await login(page, 'front', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await page.evaluate(() => {
      window.location.hash = 'appointments-section';
    });
    await showAllAppointments(page);
    const card = page.locator(`[data-appointment-card="${row.appointmentId}"]`);
    await openCard(card);
    await expect(
      card.locator('[data-appointment-action="cancel"]')
    ).toBeVisible();
    await expect(
      card.locator('[data-appointment-action="delete"]')
    ).toHaveCount(0);
  });

  // F-1201-07：兩步確認的第一步關閉時，close 事件是非同步派發的；它曾把緊接著
  // 開啟的第二步結成取消，主管選完理由按「更正爽約」沒有任何作用。
  async function openNoShowCorrection(page: Page) {
    // 更正爽約只限台北當天；固定在中午，避免跨午夜那一分鐘落到昨天。
    await page.clock.setFixedTime(new Date('2030-01-02T12:00:00+08:00'));
    const row = {
      appointmentId: 'appointment_online_ns_001',
      status: 'no_show' as ContractBooking['status'],
      startsAt: '2030-01-02T03:59:00.000Z',
      endsAt: '2030-01-02T04:29:00.000Z',
      bookingKind: 'initial' as const,
      slotId: 'slot_overlay_open',
      patientId: 'patient_opaque_ns_001'
    };
    await stubV1(
      page,
      { slots: [] },
      'closed',
      {},
      { listBookings: () => [row] }
    );
    const corrections: Array<Record<string, unknown>> = [];
    await page.route('**/v1/bookings/*/correct-no-show', async (route) => {
      corrections.push(route.request().postDataJSON());
      row.status = 'arrived';
      await route.fulfill({
        json: {
          appointmentId: row.appointmentId,
          status: 'arrived',
          startsAt: row.startsAt,
          endsAt: row.endsAt
        }
      });
    });
    await login(page, 'admin', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await page.evaluate(() => {
      window.location.hash = 'appointments-section';
    });
    await showAllAppointments(page);
    // The hash change scrolls to the section smoothly; a summary click sent
    // mid-scroll left the menu closed on WebKit CI (2026-12-02, twice on main).
    await waitForScrollIdle(page);
    const card = page.locator(`[data-appointment-card="${row.appointmentId}"]`);
    await openCard(card);
    await card.locator('[data-appointment-action="correct_no_show"]').click();
    const dialog = page.locator('.confirm-dialog');
    await expect(dialog).toContainText('恢復為哪個狀態');
    // 選項和恢復之後列上顯示的狀態是同一套字。
    await expect(dialog.locator('select option:not([value=""])')).toHaveText([
      '已約',
      '已到診'
    ]);
    await dialog.locator('select').selectOption('arrived');
    return { dialog, corrections };
  }

  for (const viewport of [
    { width: 390, height: 664 },
    { width: 1280, height: 800 }
  ]) {
    test(`manager no-show correction submits through both confirmations (${viewport.width}px)`, async ({
      page
    }) => {
      await page.setViewportSize(viewport);
      const { dialog, corrections } = await openNoShowCorrection(page);
      await dialog.getByRole('button', { name: '下一步' }).click();
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText('確定更正這筆爽約');
      await dialog
        .locator('select')
        .selectOption('no_show_patient_arrived_late');
      await dialog.getByRole('button', { name: '更正爽約' }).click();

      await expect(page.locator('#status')).toContainText('已更正爽約');
      expect(corrections).toHaveLength(1);
      expect(corrections[0]).toMatchObject({
        restoreTo: 'arrived',
        reasonCode: 'no_show_patient_arrived_late'
      });
    });
  }

  test('a double-click on the first step never confirms the second step', async ({
    page
  }) => {
    const { dialog, corrections } = await openNoShowCorrection(page);
    await dialog.getByRole('button', { name: '下一步' }).dblclick();
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('確定更正這筆爽約');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    expect(corrections).toHaveLength(0);
  });

  test('online follow-up history stays visible once a follow-up is booked', async ({
    page
  }) => {
    const source = {
      appointmentId: 'appointment_online_src_001',
      status: 'completed' as const,
      startsAt: upcomingIso(-72),
      endsAt: upcomingIso(-71.5),
      bookingKind: 'initial' as const,
      slotId: 'slot_src',
      patientId: 'patient_opaque_fu_001',
      followUp: {
        decision: 'required' as const,
        dueAt: null,
        current: true,
        scheduledAppointmentId: 'appointment_online_fu_002' as
          string | undefined
      }
    };
    const followUp = {
      appointmentId: 'appointment_online_fu_002',
      status: 'confirmed' as const,
      startsAt: upcomingIso(72),
      endsAt: upcomingIso(72.5),
      bookingKind: 'follow_up' as const,
      slotId: 'slot_fu',
      patientId: 'patient_opaque_fu_001'
    };
    const listed = [source, followUp];
    await stubV1(
      page,
      { slots: [] },
      'closed',
      {
        delete: {
          appointmentId: source.appointmentId,
          deleted: true,
          auditEventId: 'audit_online_src_deleted_key'
        }
      },
      { listBookings: () => listed }
    );
    await login(page, 'admin', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await page.evaluate(() => {
      window.location.hash = 'appointments-section';
    });
    await showAllAppointments(page);
    await expect(
      page.locator(`[data-appointment-card="${followUp.appointmentId}"]`)
    ).toBeVisible();
    await expect(page.locator('[data-follow-up-pending]')).toHaveCount(0);

    // 「全部」只列今天起的預約；過去的來源預約在「已完成」裡看。
    await page.locator('#appointment-status-filter').selectOption('completed');
    await expect(
      page.locator(`[data-appointment-card="${source.appointmentId}"]`)
    ).toBeVisible();
    // 回診預約不在了（例如已取消）：來源列回到待安排，按鈕與確認框改說「改為不用回診」。
    listed.pop();
    source.followUp.scheduledAppointmentId = undefined;
    // 篩選下拉還有焦點時，同步機制會暫不重畫（避免洗掉輸入）；先離開焦點再重讀。
    await page.evaluate(() => {
      (document.activeElement as HTMLElement | null)?.blur();
      document.getElementById('sync-refresh')?.click();
    });
    const pending = page.locator(
      `[data-appointment-card="${source.appointmentId}"]`
    );
    await openCard(pending);
    await expect(pending.locator('[data-follow-up-cancel]')).toHaveText(
      /不用回診/
    );
    await pending.locator('[data-follow-up-cancel]').click();
    const dialog = page.locator('.confirm-dialog');
    // 標題問「改為不用回診？」，內文不再重複問一次。
    await expect(dialog).toContainText('改為不用回診？');
    await expect(dialog).not.toContainText('確定改為不用回診');
    await expect(dialog).toContainText('這只會把回診決定改成「不用回診」');
    await expect(dialog).not.toContainText('取消這筆回診安排');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();

    // 刪掉記著「要回診」的就診：先說回診資格會一起取消，刪完再說一次。
    await clickDelete(pending);
    await expect(dialog).toContainText('刪除後回診資格會一起取消');
    await expect(dialog).not.toContainText('已約好的回診會保留');
    await dialog.locator('select').selectOption('created_in_error');
    listed.splice(0);
    await dialog.locator('.button-danger').click();
    await expect(page.locator('#status')).toContainText('回診資格也一起取消了');
  });

  // 「剛被別人改過」只給別人改的：自己的寫入不說（workbench-lifecycle），背景重讀帶回
  // 別人改過的時間，展開中的卡片要說。
  test('an open card says when someone else changed the booking', async ({
    page
  }) => {
    const booking = {
      appointmentId: 'appointment_online_other_001',
      status: 'confirmed' as const,
      startsAt: upcomingIso(72),
      endsAt: upcomingIso(72.5),
      bookingKind: 'initial' as const,
      slotId: 'slot_other',
      patientId: 'patient_opaque_other_001'
    };
    await stubV1(
      page,
      { slots: [] },
      'closed',
      {},
      { listBookings: () => [booking] }
    );
    await login(page, 'admin', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await page.evaluate(() => {
      window.location.hash = 'appointments-section';
    });
    await showAllAppointments(page);
    const card = page.locator(
      `[data-appointment-card="${booking.appointmentId}"]`
    );
    await openCard(card);
    const note = card.locator('[data-card-updated]');
    await expect(note).toBeHidden();

    booking.startsAt = upcomingIso(96);
    booking.endsAt = upcomingIso(96.5);
    await page.evaluate(() => {
      (document.activeElement as HTMLElement | null)?.blur();
      document.getElementById('sync-refresh')?.click();
    });
    await expect(note).toBeVisible();
    await expect(note).toHaveText('這筆預約剛被別人改過，已更新成最新的內容。');
  });

  // 卡片在沒顯示的頁面上時，背景重讀帶回別人的備註不會重畫它；之後自己在別頁寫入，
  // 也不能把別人的修改算成自己的（審查 12/18）。
  test('a hidden open card still flags another change after your own write elsewhere', async ({
    page
  }) => {
    const startsAt = upcomingIso(48);
    const booking = {
      appointmentId: 'appointment_online_other_002',
      status: 'confirmed' as const,
      startsAt: upcomingIso(72),
      endsAt: upcomingIso(72.5),
      bookingKind: 'initial' as const,
      slotId: 'slot_other',
      patientId: 'patient_opaque_other_002',
      noteText: undefined as string | undefined
    };
    await stubV1(
      page,
      {
        slots: [
          {
            slotId: 'slot_own_open',
            kind: 'initial',
            startsAt,
            available: true
          }
        ]
      },
      {
        appointmentId: 'appointment_own_001',
        status: 'confirmed',
        startsAt,
        endsAt: upcomingIso(48.5)
      },
      {},
      { listBookings: () => [booking] }
    );
    await login(page, 'admin', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await page.evaluate(() => {
      window.location.hash = 'appointments-section';
    });
    await showAllAppointments(page);
    const card = page.locator(
      `[data-appointment-card="${booking.appointmentId}"]`
    );
    await openCard(card);

    await showPanel(page, 'booking-section');
    booking.noteText = '別人剛寫的備註';
    await page.evaluate(() => {
      (document.activeElement as HTMLElement | null)?.blur();
      document.getElementById('sync-refresh')?.click();
    });
    await page.locator('#booking-name').fill('測試患者甲');
    await page.locator('#booking-phone').fill('0912345678');
    await page.locator('#booking-birth-month').fill('05');
    await page.locator('#booking-birth-day').fill('20');
    await page.locator('#booking-nationality [value="domestic"]').check();
    await page.locator('#booking-notice-channel [value="front_desk"]').check();
    await page.locator('#booking-kind [value="initial"]').check();
    await page.locator('#booking-items [data-booking-item]').first().check();
    await chooseCalendarSlot(page.locator('#slots'), 'slot_own_open');
    await page.locator('#booking-form button[type="submit"]').click();
    await expect(page.locator('#booking-done')).toContainText('約好了');

    await showPanel(page, 'appointments-section');
    await expect(card).toHaveClass(/is-open/);
    await expect(card.locator('[data-card-updated]')).toHaveText(
      '這筆預約剛被別人改過，已更新成最新的內容。'
    );
    await expect(card.locator('[name="noteText"]')).toHaveValue(
      '別人剛寫的備註'
    );
  });
});

// Return lookup is an identity boundary, not merely a navigation action.
// All identities and responses below are synthetic. Delay the response, not
// the click, so the first write can have committed before the second lookup.
test.describe('managed return booking context isolation', () => {
  type SyntheticReturn = {
    phone: string;
    month: string;
    day: string;
    session: string;
    booking: ContractBooking;
  };

  function setupIdentity(suffix: 'A001' | 'B002'): SyntheticReturn {
    const first = suffix === 'A001';
    return {
      phone: first ? '0912000001' : '0912000002',
      month: first ? '01' : '02',
      day: first ? '11' : '12',
      session: `synthetic_return_${suffix}`,
      booking: {
        appointmentId: `synthetic_return_appointment_${suffix}`,
        slotId: `synthetic_slot_${suffix}`,
        startsAt: upcomingIso(first ? 48 : 72),
        status: 'confirmed',
        bookingKind: 'follow_up'
      }
    };
  }

  async function lookup(page: Page, patient: SyntheticReturn) {
    if (await page.locator('.booking-lookup-card').isVisible())
      await lookupAgain(page);
    await page.locator('#booking-lookup-phone').fill(patient.phone);
    await page.locator('#booking-lookup-birth-month').fill(patient.month);
    await page.locator('#booking-lookup-birth-day').fill(patient.day);
    await page.locator('#booking-lookup-form button[type="submit"]').click();
    await expect(page.locator('#booking-lookup-status')).toContainText(
      '找到 1 筆預約'
    );
    await expect(page.locator('.booking-lookup-card')).toHaveCount(1);
    await expect(
      page.locator(`[data-managed-cancel="${patient.booking.appointmentId}"]`)
    ).toHaveCount(1);
    expect(await page.evaluate(() => sessionStorage.getItem('itrs'))).toBe(
      patient.session
    );
  }

  for (const scenario of [
    { mutation: 'cancel', status: 200, next: 'identity' },
    { mutation: 'reschedule', status: 200, next: 'identity' },
    { mutation: 'cancel', status: 503, next: 'identity' },
    { mutation: 'cancel', status: 401, next: 'identity' },
    { mutation: 'cancel', status: 200, next: 'invalid' },
    { mutation: 'reschedule', status: 200, next: 'after-refresh-start' },
    { mutation: 'cancel', status: 503, next: 'same-identity' }
  ] as const) {
    const { mutation, status, next } = scenario;
    test(`return ${mutation} HTTP ${status} respects ${next} context`, async ({
      page
    }) => {
      const a = setupIdentity('A001');
      const b = setupIdentity('B002');
      const target = {
        slotId: 'synthetic_slot_target',
        kind: 'follow_up',
        startsAt: upcomingIso(96),
        available: true
      };
      let release!: () => void;
      let started!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      const requestStarted = new Promise<void>((resolve) => {
        started = resolve;
      });
      let releaseRefresh!: () => void;
      let refreshStarted!: () => void;
      const pendingRefresh = new Promise<void>((resolve) => {
        releaseRefresh = resolve;
      });
      const refreshRequestStarted = new Promise<void>((resolve) => {
        refreshStarted = resolve;
      });
      const requests: Array<{ identity: string; key: string }> = [];
      let committed = false;
      let heldRefresh = false;
      const path = `/v1/bookings/${a.booking.appointmentId}/${mutation}`;
      const success = {
        ...a.booking,
        ...(mutation === 'cancel'
          ? { status: 'cancelled' }
          : { startsAt: target.startsAt, slotId: target.slotId })
      };

      // No provider or external network is needed for this browser test.
      await page.route('**/*', (route) => {
        const url = new URL(route.request().url());
        return ['127.0.0.1', 'localhost'].includes(url.hostname)
          ? route.continue()
          : route.abort();
      });
      await page.route('**/v1/**', async (route) => {
        const url = new URL(route.request().url()).pathname;
        const method = route.request().method();
        const header = route.request().headers()['x-return-session'];
        const deny = (code: number, error: string) =>
          route.fulfill({ status: code, json: { error: { code: error } } });
        if (url === '/v1/slots' && method === 'GET') {
          if (next === 'after-refresh-start' && committed && !heldRefresh) {
            heldRefresh = true;
            refreshStarted();
            await pendingRefresh;
          }
          return route.fulfill({
            json: {
              slots: [
                ...[a, b].map(({ booking }) => ({
                  slotId: booking.slotId,
                  startsAt: booking.startsAt,
                  kind: booking.bookingKind,
                  available: false
                })),
                target
              ]
            }
          });
        }
        if (url === '/v1/schedule' && method === 'GET') {
          return route.fulfill({
            json: {
              publishedVersion: 1,
              publishedAt: upcomingIso(0),
              schedule: initialState().schedule
            }
          });
        }
        if (url === '/v1/return-lookup' && method === 'POST') {
          const body = route.request().postDataJSON();
          const patient = [a, b].find(
            (p) =>
              body.phone === p.phone &&
              body.birthDate === `--${p.month}-${p.day}`
          );
          if (patient === undefined) return deny(404, 'NOT_FOUND');
          return route.fulfill({
            json: {
              outcome: 'existing',
              sessionId: patient.session,
              appointmentId: patient.booking.appointmentId,
              startsAt: patient.booking.startsAt,
              expiresAt: upcomingIso(0.25)
            }
          });
        }
        if (method === 'GET') {
          const patient = [a, b].find(
            (p) => url === `/v1/bookings/${p.booking.appointmentId}`
          );
          if (patient !== undefined) {
            return header === patient.session
              ? route.fulfill({ json: patient.booking })
              : deny(401, 'UNAUTHENTICATED');
          }
        }
        if (url === path && method === 'POST') {
          const body = route.request().postDataJSON();
          requests.push({
            identity:
              header === a.session ? 'A' : header === b.session ? 'B' : 'other',
            key: body.idempotencyKey
          });
          if (header !== a.session) return deny(403, 'FORBIDDEN');
          expect(body.idempotencyKey).toMatch(/^idem_/);
          if (mutation === 'reschedule')
            expect(body.targetSlotId).toBe(target.slotId);
          if (requests.length > 1 && next === 'same-identity') {
            committed = true;
            return route.fulfill({ json: success });
          }
          if (status === 200) committed = true;
          started();
          await pending;
          if (status === 200) return route.fulfill({ json: success });
          return deny(
            status,
            status === 401 ? 'UNAUTHENTICATED' : 'SERVICE_UNAVAILABLE'
          );
        }
        return deny(404, 'NOT_FOUND');
      });

      try {
        await page.goto('/booking?internalTestBooking=1');
        await page.locator('#booking-management-open').click();
        await lookup(page, a);
        const button = page.locator(`[data-managed-${mutation}]`);
        const control = await button.elementHandle();
        if (control === null) throw new Error('Missing mutation control.');
        if (mutation === 'reschedule')
          await pickRescheduleSlot(page, target.slotId);
        else await button.click();
        await page
          .getByRole('button', {
            name: mutation === 'cancel' ? '確認取消' : '確認改期'
          })
          .click();
        await requestStarted;
        expect(requests.map((request) => request.identity)).toEqual(['A']);
        await expect(button).toBeDisabled();

        const settled = page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === path &&
            response.request().method() === 'POST'
        );
        // A second lookup may happen without closing the dialog. The
        // response from the first identity must not enter the new context.
        if (next === 'after-refresh-start') {
          release();
          await refreshRequestStarted;
          await lookup(page, b);
          const refreshSettled = page.waitForResponse(
            (response) =>
              new URL(response.url()).pathname === '/v1/slots' &&
              response.request().method() === 'GET'
          );
          releaseRefresh();
          await (await refreshSettled).finished();
          // Wait for the fetch continuation and its UI rendering, not just
          // the earlier mutation response (which has already settled).
          await page.evaluate(
            () =>
              new Promise<void>((resolve) =>
                requestAnimationFrame(() =>
                  requestAnimationFrame(() => resolve())
                )
              )
          );
        } else {
          if (next === 'identity') await lookup(page, b);
          if (next === 'invalid') {
            await lookupAgain(page);
            await page.locator('#booking-lookup-birth-day').fill('');
            await page
              .locator('#booking-lookup-form button[type="submit"]')
              .click();
            await expect(page.locator('#booking-lookup-status')).toContainText(
              '請填寫出生的日期'
            );
          }
          release();
        }

        const response = await settled;
        expect(response.status()).toBe(status);
        await response.finished();
        await expect
          .poll(() => control.evaluate((element) => element.dataset.busy))
          .toBeUndefined();

        const retry = page.locator('#booking-lookup-status .inline-retry');
        if (next === 'same-identity') {
          await expect(retry).toBeVisible();
          await retry.click();
          await expect(page.locator('#booking-lookup-status')).toContainText(
            '預約已取消'
          );
          expect(committed).toBe(true);
          expect(requests.map((request) => request.identity)).toEqual([
            'A',
            'A'
          ]);
          expect(requests[1]?.key).toBe(requests[0]?.key);
          return;
        }

        // If the old uncertain result displays a retry, invoke that real
        // control: it must not send A's operation using B's current session.
        if (await retry.isVisible()) {
          const second = page.waitForResponse(
            (result) =>
              new URL(result.url()).pathname === path &&
              result.request().method() === 'POST'
          );
          await retry.click();
          expect((await second).status()).toBe(403);
        }
        expect(requests.map((request) => request.identity)).toEqual(['A']);
        expect(committed).toBe(status === 200);
        await expect(retry).toHaveCount(0);
        if (next === 'invalid') {
          await expect(page.locator('.booking-lookup-card')).toHaveCount(0);
          expect(
            await page.evaluate(() => sessionStorage.getItem('itrs'))
          ).toBeNull();
          await expect(page.locator('#booking-lookup-status')).toContainText(
            '請填寫出生的日期'
          );
        } else {
          await expect(page.locator('.booking-lookup-card')).toHaveCount(1);
          for (const [person, count] of [
            [b, 1],
            [a, 0]
          ] as const)
            await expect(
              page.locator(
                `[data-managed-cancel="${person.booking.appointmentId}"]`
              )
            ).toHaveCount(count);
          expect(
            await page.evaluate(() => sessionStorage.getItem('itrs'))
          ).toBe(b.session);
          await expect(page.locator('#booking-lookup-status')).toContainText(
            '找到 1 筆預約'
          );
        }
      } finally {
        release();
        releaseRefresh();
      }
    });
  }

  test('same-appointment actions stay locked through occupancy refresh and can resume after settlement', async ({
    page
  }) => {
    const patient = setupIdentity('A001');
    const slots = ['first', 'second', 'third'].map((name, index) => ({
      slotId: `synthetic_grid_slot_${name}`,
      kind: 'follow_up',
      startsAt: upcomingIso(48 + 24 * index)
    }));
    let active = slots[0]!;
    const detail = () => ({
      ...patient.booking,
      startsAt: active.startsAt,
      slotId: active.slotId
    });
    const listed = () => ({
      slots: slots.map((slot) => ({
        ...slot,
        available: slot.slotId !== active.slotId
      }))
    });
    let releaseOld!: () => void;
    let oldStarted!: () => void;
    let newSettled!: () => void;
    const holdOld = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });
    const started = new Promise<void>((resolve) => {
      oldStarted = resolve;
    });
    const settled = new Promise<void>((resolve) => {
      newSettled = resolve;
    });
    const writes: string[] = [];
    let oldHeld = false;
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url());
      return ['127.0.0.1', 'localhost'].includes(url.hostname)
        ? route.continue()
        : route.abort();
    });
    await page.route('**/v1/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      const method = route.request().method();
      const header = route.request().headers()['x-return-session'];
      if (path === '/v1/schedule' && method === 'GET')
        return route.fulfill({
          json: {
            publishedVersion: 1,
            publishedAt: upcomingIso(0),
            schedule: initialState().schedule
          }
        });
      if (path === '/v1/slots' && method === 'GET') {
        const snapshot = listed();
        if (writes.length === 1 && !oldHeld) {
          oldHeld = true;
          oldStarted();
          await holdOld;
          return route.fulfill({
            headers: { 'x-synthetic-grid': 'older' },
            json: snapshot
          });
        }
        await route.fulfill({ json: snapshot });
        if (writes.length === 2) newSettled();
        return;
      }
      if (path === '/v1/return-lookup' && method === 'POST') {
        expect(route.request().postDataJSON()).toEqual({
          phone: patient.phone,
          birthDate: `--${patient.month}-${patient.day}`
        });
        return route.fulfill({
          json: {
            outcome: 'existing',
            sessionId: patient.session,
            appointmentId: patient.booking.appointmentId,
            startsAt: active.startsAt,
            expiresAt: upcomingIso(0.25)
          }
        });
      }
      if (
        path === `/v1/bookings/${patient.booking.appointmentId}` &&
        method === 'GET'
      ) {
        expect(header).toBe(patient.session);
        return route.fulfill({ json: detail() });
      }
      if (
        path === `/v1/bookings/${patient.booking.appointmentId}/cancel` &&
        method === 'POST'
      ) {
        writes.push('unexpected_cancel');
        return route.fulfill({
          status: 409,
          json: { error: { code: 'CONFLICT' } }
        });
      }
      if (
        path === `/v1/bookings/${patient.booking.appointmentId}/reschedule` &&
        method === 'POST'
      ) {
        expect(header).toBe(patient.session);
        const target = route.request().postDataJSON().targetSlotId;
        const index = writes.length + 1;
        expect(target).toBe(slots[index]?.slotId);
        active = slots[index]!;
        writes.push(target);
        return route.fulfill({ json: detail() });
      }
      return route.fulfill({
        status: 404,
        json: { error: { code: 'NOT_FOUND' } }
      });
    });
    try {
      await page.goto('/booking?internalTestBooking=1');
      await page.locator('#booking-management-open').click();
      await lookup(page, patient);
      const change = async (slotId: string) => {
        await pickRescheduleSlot(page, slotId);
        await page.getByRole('button', { name: '確認改期' }).click();
      };
      // First write commits, but its slots snapshot is held in flight.
      // Until its presentation settles, neither cancel nor another move
      // of the same appointment may dispatch, even after a dialog rerender.
      await change(slots[1]!.slotId);
      await started;
      const cancel = page.locator('[data-managed-cancel]');
      const reschedule = page.locator('[data-managed-reschedule]');
      for (const reopen of [false, true]) {
        if (reopen) {
          await page.locator('#booking-management-close').click();
          await page.locator('#booking-management-open').click();
        }
        // 送出中不能再挑時段：月曆收起，只剩停用的按鈕。
        await expect(page.locator('[data-target-slot]')).toHaveCount(0);
        for (const button of [cancel, reschedule]) {
          await expect(button).toBeDisabled();
          // Disabled native controls cannot dispatch a keyboard-triggered
          // mutation; this proves both pointer and keyboard suppression.
          await button.press('Enter');
          await expect(page.locator('.confirm-dialog')).not.toBeVisible();
        }
        expect(writes).toEqual([slots[1]!.slotId]);
      }

      const previous = page.waitForResponse(
        async (response) =>
          new URL(response.url()).pathname === '/v1/slots' &&
          (await response.headerValue('x-synthetic-grid')) === 'older'
      );
      releaseOld();
      await (await previous).finished();
      await expect(reschedule).toBeEnabled();
      await expect(reschedule).not.toHaveAttribute('aria-disabled', 'true');
      await expect(page.locator('#booking-lookup-status')).toContainText(
        '預約已改期'
      );

      // The now-settled appointment can be moved a second time normally.
      await change(slots[2]!.slotId);
      await settled;
      await expect(page.locator('#booking-lookup-status')).toContainText(
        '預約已改期'
      );
      await expect(reschedule).toBeEnabled();
      await page.locator('#booking-management-close').click();
      await page.locator('#booking-management-open').click();
      expect(writes).toEqual([slots[1]!.slotId, slots[2]!.slotId]);
      const targets = await rescheduleTargets(page);
      expect(targets).toContain(slots[1]!.slotId);
      expect(targets).not.toContain(slots[2]!.slotId);
    } finally {
      releaseOld();
    }
  });
});

// E3：患者預約頁的失敗路徑、結果頁與焦點。stubV1 之後再註冊的 route 優先。
test.describe('patient booking page failure and result states', () => {
  const SLOT = 'slot_e3_open';
  const slotsOf = (available: boolean, startsAt: string) => ({
    slots: [{ slotId: SLOT, kind: 'initial', startsAt, available }]
  });

  async function reachSubmit(page: Page) {
    await page.goto('/booking?internalTestBooking=1');
    await page.evaluate(() => window.localStorage.clear());
    await page.reload();
    await openPatientSlotStep(page);
    await page.locator(`[data-patient-slot="${SLOT}"]`).click();
    await fillPatientCreateForm(page);
  }

  // web-booking-1-1＋booking-A7：逾時／5xx 結果不明，不能說「未送出」；
  // 失敗訊息要在 320×568 的視窗內，而且焦點在訊息上。
  test('uncertain create result says it cannot be confirmed and lands the focus on the message', async ({
    page
  }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await stubV1(page, slotsOf(true, upcomingIso(48)), 'closed');
    await reachSubmit(page);
    await page.locator('#confirm-patient-booking').click();
    const status = page.locator('#patient-submit-status');
    await expect(status).toContainText('還不確定有沒有約成');
    await expect(status).not.toContainText('未送出預約');
    await expect(status.locator('.inline-retry')).toBeVisible();
    // S1：初診查不到，不能引導去查詢；改請按重試或來電，電話是可撥的連結。
    await expect(status).not.toContainText('查詢／取消回診');
    await expect(status.locator('a[href="tel:+886225771314"]')).toBeVisible();
    // N6：焦點在下一步要按的「重試」，不放在整則訊息上（避免唸兩次）；「送出預約」這時
    // 收起來，不並排兩顆一樣的（第四輪看圖後）。
    await expect(status.locator('.inline-retry')).toBeFocused();
    await expect(page.locator('#confirm-patient-booking')).toBeHidden();
    // 捲到訊息是平滑捲動（scroll-motion，未要求減少動態）：等它停下再量，整則都在視窗內。
    await expect(status).toBeInViewport({ ratio: 1 });
  });

  test('a rejected create (4xx) still says it was not sent', async ({
    page
  }) => {
    await stubV1(page, slotsOf(true, upcomingIso(48)), 'closed');
    await page.route('**/v1/bookings', (route) =>
      route.request().method() === 'POST'
        ? route.fulfill({
            status: 400,
            json: {
              error: { code: 'VALIDATION_FAILED', message: '輸入內容不正確。' }
            }
          })
        : route.fallback()
    );
    await reachSubmit(page);
    await page.locator('#confirm-patient-booking').click();
    await expect(page.locator('#patient-submit-status')).toContainText(
      '未送出預約：輸入內容不正確'
    );
  });

  // web-booking-1-2：名額被搶後刷新時段表並清掉選取。
  test('a taken slot refreshes the grid so it can no longer be picked', async ({
    page
  }) => {
    const startsAt = upcomingIso(48);
    await stubV1(page, slotsOf(true, startsAt), 'closed');
    let taken = false;
    await page.route('**/v1/slots**', (route) =>
      taken && route.request().method() === 'GET'
        ? route.fulfill({ json: slotsOf(false, startsAt) })
        : route.fallback()
    );
    await page.route('**/v1/bookings', (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      taken = true;
      return route.fulfill({
        status: 409,
        json: {
          error: {
            code: 'CONFLICT',
            message: '這個時段剛被預約走或已無法預約，請另選時段。'
          }
        }
      });
    });
    await reachSubmit(page);
    await page.locator('#confirm-patient-booking').click();
    // 時段被搶：直接回到步驟二，訊息在那裡，時段表已刷新。
    await expect(page.locator('#patient-read-status')).toHaveText(
      '沒約到：這個時段不能約了，請選別的。'
    );
    await expect(page.locator(`[data-patient-slot="${SLOT}"]`)).toHaveCount(0);
  });

  // web-patient-3：重讀時段失敗時清單是空的，但那是「沒讀到」，不是「沒有時段」。
  async function failSlotReads(page: Page) {
    const reads = { fail: false };
    await page.route('**/v1/slots**', (route) =>
      reads.fail && route.request().method() === 'GET'
        ? route.fulfill({
            status: 500,
            json: { error: { code: 'INTERNAL_ERROR' } }
          })
        : route.fallback()
    );
    return reads;
  }
  async function expectUnreadThenRetry(
    page: Page,
    reads: { fail: boolean },
    slotId: string
  ) {
    const box = page.locator('#patient-slots');
    // Q3：一句標題、怎麼辦，再來是「重試」與打電話兩顆整行的按鈕。
    await expect(box.locator('strong')).toHaveText('現在讀不到可以約的時間');
    await expect(box.locator('p')).toHaveText(
      '請按「重試」，或直接打電話給我們。'
    );
    await expect(box.locator('a[href="tel:+886225771314"]')).toBeVisible();
    // 上面不再另寫一句標題（A3：同一件事不講兩次）。
    await expect(page.locator('#active-slot-date-label')).toBeEmpty();
    await expect(page.locator('[data-booking-step="2"]')).not.toContainText(
      '目前沒有可以約的時間'
    );
    // 還是讀不到：說明與重試都要留著。
    await box.getByRole('button', { name: '重試' }).click();
    await expect(page.locator('#patient-read-status')).toContainText(
      '現在讀不到可以約的時間'
    );
    await expect(page.locator('[data-booking-step="2"]')).not.toContainText(
      '目前沒有可以約的時間'
    );
    reads.fail = false;
    await page
      .locator('#patient-read-status')
      .getByRole('button', { name: '重試' })
      .click();
    await expect(page.locator(`[data-patient-slot="${slotId}"]`)).toBeVisible();
    await expect(box).not.toContainText('現在讀不到');
  }

  test('時段被搶後重讀又失敗，說時段讀不到並給重試，不說沒有時段', async ({
    page
  }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await stubV1(page, slotsOf(true, upcomingIso(48)), 'closed');
    const reads = await failSlotReads(page);
    await page.route('**/v1/bookings', (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      reads.fail = true;
      return route.fulfill({
        status: 409,
        json: {
          error: {
            code: 'CONFLICT',
            message: '這個時段剛被預約走或已無法預約，請另選時段。'
          }
        }
      });
    });
    await reachSubmit(page);
    await page.locator('#confirm-patient-booking').click();
    await expect(page.locator('#patient-read-status')).toContainText(
      '沒約到：這個時段不能約了'
    );
    await expectUnreadThenRetry(page, reads, SLOT);
  });

  test('約好後重讀時段失敗，幫其他人預約時不說沒有時段', async ({ page }) => {
    const startsAt = upcomingIso(48);
    await stubV1(page, slotsOf(true, startsAt), {
      appointmentId: 'appointment_api_001',
      status: 'confirmed',
      startsAt
    });
    const reads = await failSlotReads(page);
    await reachSubmit(page);
    reads.fail = true;
    await page.locator('#confirm-patient-booking').click();
    await page.getByRole('button', { name: '幫其他人預約' }).click();
    await page.locator('#patient-services [data-service]').first().click();
    await expectUnreadThenRetry(page, reads, SLOT);
  });

  // web-patient-7：上一次查回診的確認過期了，和現在正在約的初診無關。
  test('回診確認過期後重新載入，正在約的初診不會被清掉', async ({ page }) => {
    await stubV1(
      page,
      slotsOf(true, upcomingIso(48)),
      'closed',
      {},
      { readFailures: { bookings: 401 } }
    );
    await page.goto('/booking?internalTestBooking=1');
    await openPatientSlotStep(page);
    await page.locator(`[data-patient-slot="${SLOT}"]`).click();
    await page.evaluate(() => sessionStorage.setItem('itrs', 'expired_001'));
    await page.reload();
    await expect(page.locator('[data-booking-step="3"]')).toBeVisible();
    await expect(page.locator('#patient-status')).toHaveText(
      '已帶回剛才選的時段。'
    );
    await expect(page.locator('#booking-confirmation-summary')).toContainText(
      '初診'
    );
    expect(
      await page.evaluate(() => sessionStorage.getItem('itrs'))
    ).toBeNull();
  });

  const bothKinds = {
    slots: (['initial', 'follow_up'] as const).map((kind, index) => ({
      slotId: `slot_${kind}`,
      kind,
      startsAt: upcomingIso(48 + 24 * index),
      available: true
    }))
  };
  const returnLookup = {
    outcome: 'schedule',
    sessionId: 'return_session_e3'
  } as const;

  test('先選了初診時段再改走回診：回診過期後重新載入，不會跳回舊的初診', async ({
    page
  }) => {
    await stubV1(
      page,
      bothKinds,
      'closed',
      {},
      { returnLookup, readFailures: { bookings: 401 } }
    );
    await page.goto('/booking?internalTestBooking=1');
    await openPatientSlotStep(page);
    await page.locator('[data-patient-slot="slot_initial"]').click();
    await startVerifiedReturnBooking(page);
    await page.reload();
    await expect(page.locator('#patient-status')).toContainText(
      '過太久了，請重新查詢'
    );
    await expect(page.locator('[data-booking-step="1"]')).toBeVisible();
  });

  // web-patient-8：確認過回診，想改替家人約初診。
  test('確認回診身分後，第一步有「改約初診」，按了就清掉回診身分', async ({
    page
  }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await stubV1(page, bothKinds, 'closed', {}, { returnLookup });
    await page.goto('/booking?internalTestBooking=1');
    const again = page.getByRole('button', { name: '改約初診' });
    await expect(page.locator('[data-booking-type="initial"]')).toBeEnabled();
    await expect(again).toBeHidden();
    await startVerifiedReturnBooking(page);
    await page.locator('[data-booking-back="1"]').click();
    await expect(page.locator('[data-booking-type="initial"]')).toBeDisabled();
    await expect(page.locator('#follow-up-choice-status')).toHaveText(
      '回診狀態：已確認回診身分，這次請改約回診；要約初診請按「改約初診」。'
    );
    await again.click();
    await expect(again).toBeHidden();
    await expect(page.locator('[data-booking-type="initial"]')).toBeEnabled();
    expect(
      await page.evaluate(() => sessionStorage.getItem('itrs'))
    ).toBeNull();
    await openPatientSlotStep(page);
    await page.locator('[data-patient-slot="slot_initial"]').click();
    await expect(page.locator('#patient-identity-section')).toBeVisible();
    await expect(page.locator('#patient-phone')).toHaveValue('');
  });

  // web-patient-9：沒網路時請求根本沒送出去；送出過一次、結果不明之後就不能這樣說。
  test('離線時送出說沒有網路，接上網路後重試就送出', async ({
    page,
    context
  }) => {
    const startsAt = upcomingIso(48);
    await stubV1(page, slotsOf(true, startsAt), {
      appointmentId: 'appointment_api_001',
      status: 'confirmed',
      startsAt
    });
    await reachSubmit(page);
    const status = page.locator('#patient-submit-status');
    await context.setOffline(true);
    await page.locator('#confirm-patient-booking').click();
    await expect(status).toContainText(
      '未送出預約：目前沒有網路連線，請確認連線後重試。'
    );
    await expect(status).not.toContainText('無法確認');
    // 還沒送出過：改了內容就請他重按送出，不說前一次可能已經建立。
    await page.locator('#patient-note').fill('想改坐靠走道的位置');
    await status.getByRole('button', { name: '重試' }).click();
    await expect(status).toContainText(
      '未送出預約：內容改過了，請按「送出預約」。'
    );
    await context.setOffline(false);
    await page.locator('#confirm-patient-booking').click();
    await expect(page.locator('[data-booking-result]')).toBeVisible();
  });

  test('結果不明之後離線或改了內容，都不說沒有送出', async ({
    page,
    context
  }) => {
    await stubV1(page, slotsOf(true, upcomingIso(48)), 'closed');
    await reachSubmit(page);
    const status = page.locator('#patient-submit-status');
    await page.locator('#confirm-patient-booking').click();
    await expect(status).toContainText('還不確定有沒有約成');

    await context.setOffline(true);
    await status.getByRole('button', { name: '重試' }).click();
    await expect(status).toContainText('還不確定有沒有約成');
    // 不按重試、在欄位裡按 Enter 送出也一樣：前一次可能已經建立。
    await page.locator('#patient-name').press('Enter');
    await expect(status).toContainText('還不確定有沒有約成');
    await expect(status).not.toContainText('未送出');

    await context.setOffline(false);
    await page.locator('#patient-note').fill('想改坐靠走道的位置');
    await status.getByRole('button', { name: '重試' }).click();
    await expect(status).toContainText('前一次送出的結果還不確定');
    await expect(status).not.toContainText('未送出');
    await expect(status.locator('a[href="tel:+886225771314"]')).toBeVisible();

    // 改過的內容是另一個請求：再按一次補不到前一筆，不能保證不會重複。
    const submit = page.locator('#confirm-patient-booking');
    await submit.click();
    await expect(status).toContainText('這次有沒有送到也還不確定');
    await expect(status).toContainText(
      '前一次送出的結果還不確定，可能已經建立'
    );
    await expect(status).not.toContainText('不會重複');
    await context.setOffline(true);
    await page.locator('#patient-name').press('Enter');
    await expect(status).toContainText('這次沒有送出：目前沒有網路連線');
    await expect(status).toContainText(
      '前一次送出的結果還不確定，可能已經建立'
    );
    await expect(status).not.toContainText('不會重複');
  });

  // 依序回答每一次建立預約：數字是 HTTP 狀態，用完就用最後一個。
  async function answerCreates(page: Page, answers: [number, string?][]) {
    const keys: string[] = [];
    await page.route('**/v1/bookings', async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      keys.push(route.request().postDataJSON().idempotencyKey);
      const [status, code = 'SERVICE_UNAVAILABLE'] =
        answers[Math.min(keys.length, answers.length) - 1]!;
      await route.fulfill({ status, json: { error: { code } } });
    });
    return keys;
  }
  const EARLIER = '前一次送出的結果還不確定，可能已經建立，請來電';

  test('結果不明之後漏填或沒勾選，警告與電話都還在', async ({ page }) => {
    await stubV1(page, slotsOf(true, upcomingIso(48)), 'closed');
    await reachSubmit(page);
    const status = page.locator('#patient-submit-status');
    const submit = page.locator('#confirm-patient-booking');
    const phone = status.locator('a[href="tel:+886225771314"]');
    await submit.click();
    await expect(status).toContainText('還不確定有沒有約成');

    await page.locator('#synthetic-confirmation').uncheck();
    await submit.click();
    await expect(status).toContainText(EARLIER);
    await expect(status).toContainText('這次沒有送出：請先勾選');
    await page.locator('#synthetic-confirmation').check();
    await expect(status).toContainText(EARLIER);
    await expect(status).not.toContainText('請先勾選');
    await expect(phone).toBeVisible();

    const name = page.locator('#patient-name');
    const typed = await name.inputValue();
    await name.fill('');
    await submit.click();
    await expect(status).toContainText(EARLIER);
    await expect(status).toContainText('這次沒有送出：請看欄位下面的提示');
    await name.fill(typed);
    await expect(status).toContainText(EARLIER);
    await expect(status).not.toContainText('請看欄位下面');
    await expect(phone).toBeVisible();
  });

  for (const [name, code, own] of [
    ['內容不正確', 'VALIDATION_FAILED', '這次沒有送出：'],
    ['其他衝突', 'CONFLICT', '這次無法在網路上完成預約。']
  ] as const)
    test(`結果不明之後改內容再送出，被拒絕（${name}）也說前一次可能已經建立`, async ({
      page
    }) => {
      await stubV1(page, slotsOf(true, upcomingIso(48)), 'closed');
      const keys = await answerCreates(page, [
        [503],
        [code === 'CONFLICT' ? 409 : 400, code]
      ]);
      await reachSubmit(page);
      const status = page.locator('#patient-submit-status');
      const submit = page.locator('#confirm-patient-booking');
      await submit.click();
      await expect(status).toContainText('還不確定有沒有約成');
      await page.locator('#patient-note').fill('想改坐靠走道的位置');
      await submit.click();
      // 需要來電時號碼在下面的按鈕上，句子裡不重複（G1）。
      await expect(status).toContainText(
        code === 'CONFLICT'
          ? `${EARLIER}確認。${own}打電話 02-2577-1314`
          : `${EARLIER} 02-2577-1314 確認。${own}`
      );
      await expect(status).not.toContainText('未送出預約');
      expect(new Set(keys).size).toBe(2);
      // 前一筆仍然不明：再試還是這樣說。
      await submit.click();
      await expect(status).toContainText(EARLIER);
    });

  for (const late of [false, true])
    test(`同一個請求重試後被明確拒絕${late ? '，但隔太久已經是新的請求：仍說不確定' : '：之後離線就說沒有送出'}`, async ({
      page,
      context
    }) => {
      await page.clock.install();
      await stubV1(page, slotsOf(true, upcomingIso(48)), 'closed');
      const keys = await answerCreates(page, [
        [503],
        [400, 'VALIDATION_FAILED']
      ]);
      await reachSubmit(page);
      const status = page.locator('#patient-submit-status');
      await page.locator('#confirm-patient-booking').click();
      await expect(status).toContainText('還不確定有沒有約成');
      if (late) await page.clock.fastForward('06:00');
      await status.getByRole('button', { name: '重試' }).click();
      await expect(status).toContainText('輸入內容不正確');
      expect(new Set(keys).size).toBe(late ? 2 : 1);
      await context.setOffline(true);
      await page.locator('#confirm-patient-booking').click();
      await expect(status).toContainText(
        late ? EARLIER : '未送出預約：目前沒有網路連線'
      );
      await expect(status).not.toContainText('不會重複');
    });

  // web-other-modules-7：送出逾時、重新整理後再送一次，要是同一把 key，伺服器才會
  // 回放原本那筆，而不是說這支電話已經有預約。
  test.describe('送出結果不明之後重新整理', () => {
    const startsAt = upcomingIso(48);
    const created = {
      status: 201,
      json: { appointmentId: 'appointment_e2e_replayed', startsAt }
    };

    // 第一次逾時（但伺服器已經佔住那一格），之後照 later 回答。
    async function lostFirstAnswer(page: Page, later: object = created) {
      const sent: { idempotencyKey: string; slotId: string }[] = [];
      let taken = false;
      await stubV1(page, slotsOf(true, startsAt), 'closed');
      await page.route('**/v1/slots*', (route) =>
        route.fulfill({ json: slotsOf(!taken, startsAt) })
      );
      await page.route('**/v1/bookings', async (route) => {
        if (route.request().method() !== 'POST') return route.fallback();
        sent.push(route.request().postDataJSON());
        taken = true;
        if (sent.length === 1) return route.abort('timedout');
        await route.fulfill(later);
      });
      await reachSubmit(page);
      await page.locator('#confirm-patient-booking').click();
      await expect(page.locator('#patient-submit-status')).toContainText(
        '還不確定有沒有約成'
      );
      return sent;
    }

    test('同一份內容再送出是同一把 key，看到完成頁；儲存內容沒有個資', async ({
      page
    }) => {
      await page.setViewportSize({ width: 375, height: 667 });
      const sent = await lostFirstAnswer(page);
      const stored = await page.evaluate(() =>
        JSON.stringify([{ ...sessionStorage }, { ...localStorage }])
      );
      expect(stored).toContain(sent[0]!.idempotencyKey);
      for (const value of ['測試患者甲', '0912345678', '05-20'])
        expect(stored).not.toContain(value);

      await page.reload();
      await expect(page.locator('[data-booking-step="3"]')).toBeVisible();
      const status = page.locator('#patient-submit-status');
      await expect(status).toContainText(EARLIER);
      await expect(status).toContainText('已帶回剛才選的時段');
      // 手機上這句話在表單最後面：要捲到看得見，客人才知道別急著重填。
      await expect(status).toBeInViewport({ ratio: 1 });
      await fillPatientCreateForm(page);
      await page.locator('#confirm-patient-booking').click();
      await expect(page.locator('#booking-result')).toBeVisible();
      expect(sent).toHaveLength(2);
      expect(sent[1]).toEqual(sent[0]);

      // 有明確答覆了：記錄清掉，再重新整理從第一步開始。
      expect(
        await page.evaluate(() => JSON.stringify({ ...sessionStorage }))
      ).not.toContain(sent[0]!.idempotencyKey);
      await page.reload();
      await expect(page.locator('#patient-status')).toContainText('已載入');
      await expect(page.locator('[data-booking-step="1"]')).toBeVisible();
    });

    test('過了 5 分鐘沒有再送，重新整理就清掉送出記錄；那句說明還在', async ({
      page
    }) => {
      await lostFirstAnswer(page);
      const saved = () =>
        page.evaluate(() => sessionStorage.getItem('bookingRetry'));
      expect(await saved()).not.toBeNull();
      // 把記錄改成 5 分鐘前送的，不必真的等。
      await page.evaluate(() => {
        const records = JSON.parse(sessionStorage.getItem('bookingRetry')!);
        for (const record of records) record.at -= 300_000;
        sessionStorage.setItem('bookingRetry', JSON.stringify(records));
      });
      await page.reload();
      await expect(page.locator('.patient-body')).toContainText(EARLIER);
      expect(await saved()).toBeNull();
    });

    test('重新開始就清掉送出記錄', async ({ page }) => {
      await lostFirstAnswer(page);
      await page.locator('#booking-restart').click();
      await page.getByRole('button', { name: '清除並重新開始' }).click();
      await expect(page.locator('[data-booking-step="1"]')).toBeVisible();
      await expect
        .poll(() => page.evaluate(() => sessionStorage.getItem('bookingRetry')))
        .toBeNull();
    });

    test('改了姓名再送出是另一把 key；被拒絕也說前一次可能已經建立', async ({
      page
    }) => {
      const sent = await lostFirstAnswer(page, {
        status: 409,
        json: { error: { code: 'CONFLICT' } }
      });
      await page.reload();
      await expect(page.locator('[data-booking-step="3"]')).toBeVisible();
      await fillPatientCreateForm(page);
      await page.locator('#patient-name').fill('合成改名');
      await page.locator('#confirm-patient-booking').click();
      const status = page.locator('#patient-submit-status');
      await expect(status).toContainText('這次無法在網路上完成預約');
      await expect(status).toContainText(EARLIER);
      expect(sent[1]!.idempotencyKey).not.toBe(sent[0]!.idempotencyKey);
    });

    test('同一把 key 得到明確拒絕，前一次就有結果了，不再說還不確定', async ({
      page
    }) => {
      const sent = await lostFirstAnswer(page, {
        status: 400,
        json: {
          error: { code: 'VALIDATION_FAILED', message: '輸入內容不正確。' }
        }
      });
      await page.reload();
      await expect(page.locator('[data-booking-step="3"]')).toBeVisible();
      await fillPatientCreateForm(page);
      await page.locator('#confirm-patient-booking').click();
      const status = page.locator('#patient-submit-status');
      await expect(status).toContainText('未送出預約：輸入內容不正確');
      await expect(status).not.toContainText(EARLIER);
      expect(sent[1]!.idempotencyKey).toBe(sent[0]!.idempotencyKey);
    });

    test('重新整理後時段先讀不到，按重試才讀到：照樣接回那一格並說明', async ({
      page
    }) => {
      const sent = await lostFirstAnswer(page);
      let broken = true;
      await page.route('**/v1/slots*', (route) =>
        broken
          ? route.fulfill({
              status: 503,
              json: { error: { code: 'SERVICE_UNAVAILABLE' } }
            })
          : route.fallback()
      );
      await page.reload();
      const retry = page.locator('.inline-retry').first();
      await expect(retry).toBeVisible();
      broken = false;
      await retry.click();
      await expect(page.locator('[data-booking-step="3"]')).toBeVisible();
      await expect(page.locator('#patient-submit-status')).toContainText(
        EARLIER
      );
      await fillPatientCreateForm(page);
      await page.locator('#confirm-patient-booking').click();
      await expect(page.locator('#booking-result')).toBeVisible();
      expect(sent[1]!.idempotencyKey).toBe(sent[0]!.idempotencyKey);
    });

    test('重新整理後時段還在讀就先點了項目：照樣接回那一格並說明', async ({
      page
    }) => {
      await lostFirstAnswer(page);
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route('**/v1/slots*', async (route) => {
        await held;
        await route.fallback();
      });
      await page.reload();
      await page.locator('#patient-services [data-service]').first().click();
      release();
      await expect(page.locator('[data-booking-step="3"]')).toBeVisible();
      await expect(page.locator('#patient-submit-status')).toContainText(
        EARLIER
      );
    });

    test('另一個時段被別人約走後重新整理：回到選時段，不接回那個已知約不到的', async ({
      page
    }) => {
      const other = 'slot_e3_other';
      // 同一天的兩個時段：換時段不用先換日期。
      const startsAt = clinicDayIso('14:00');
      let sends = 0;
      const slots = () => ({
        slots: [
          ...slotsOf(sends < 1, startsAt).slots,
          {
            slotId: other,
            kind: 'initial',
            startsAt: clinicDayIso('15:00'),
            available: sends < 2
          }
        ]
      });
      await stubV1(page, slots(), 'closed');
      await page.route('**/v1/slots*', (route) =>
        route.fulfill({ json: slots() })
      );
      await page.route('**/v1/bookings', async (route) => {
        if (route.request().method() !== 'POST') return route.fallback();
        sends += 1;
        if (sends === 1) return route.abort('timedout');
        await route.fulfill({
          status: 409,
          json: { error: { code: 'CONFLICT', reason: 'SLOT_TAKEN' } }
        });
      });
      await reachSubmit(page);
      const submit = page.locator('#confirm-patient-booking');
      await submit.click();
      await expect(page.locator('#patient-submit-status')).toContainText(
        '還不確定有沒有約成'
      );
      await page.locator('[data-booking-back="2"]').click();
      await page.locator(`[data-patient-slot="${other}"]`).click();
      await submit.click();
      await expect(page.locator('[data-booking-step="2"]')).toBeVisible();
      await page.reload();
      await expect(page.locator('[data-booking-step="2"]')).toBeVisible();
      await expect(page.locator('#patient-read-status')).toContainText(EARLIER);
    });

    test('超過五分鐘就不接回那一格，但還是說前一次可能已經建立', async ({
      page
    }) => {
      await page.clock.install();
      await lostFirstAnswer(page);
      await page.clock.fastForward('06:00');
      await page.reload();
      await expect(page.locator('[data-booking-step="2"]')).toBeVisible();
      await expect(page.locator('#patient-read-status')).toContainText(EARLIER);
      await expect(page.locator('#patient-read-status')).toContainText(
        '剛才選的時段已不能預約，請重新選擇。'
      );
    });
  });

  // #862 版面：日期排成月曆的樣子，同一個星期幾在同一直欄；快滿才寫剩幾個。
  for (const width of [320, 1280])
    test(`日期按星期對齊，快滿的那天才寫數字（${width}）`, async ({ page }) => {
      await page.setViewportSize({ width, height: 700 });
      await page.clock.setFixedTime(new Date('2030-10-15T09:00:00+08:00'));
      // 十月還有七個開診日；10/18（五）只剩兩個時段。
      const slots = [16, 18, 19, 23, 24, 25, 26].flatMap((day) =>
        ['12:00', '12:30', '13:00', '13:30', '14:00']
          .slice(0, day === 18 ? 2 : 5)
          .map((time) => ({
            slotId: `slot_${day}_${time.replace(':', '')}`,
            kind: 'initial',
            startsAt: new Date(`2030-10-${day}T${time}:00+08:00`).toISOString(),
            available: true
          }))
      );
      await stubV1(page, { slots }, 'closed');
      await page.goto('/booking?internalTestBooking=1');
      await styled(page, 'patient-brand');
      await page.locator('[data-booking-type="initial"]').click();
      await page.locator('#patient-services [data-service]').first().click();
      const days = page.locator('[data-slot-date]');
      await expect(days.first()).toBeVisible();
      const boxes = await days.evaluateAll((nodes) =>
        nodes.map((node) => {
          const { left, top, width, height } = node.getBoundingClientRect();
          return {
            weekday: new Date(
              `${node.getAttribute('data-slot-date')}T12:00:00Z`
            ).getUTCDay(),
            left: Math.round(left),
            top: Math.round(top),
            width,
            height
          };
        })
      );
      const columns = new Map<number, Set<number>>();
      for (const box of boxes) {
        columns.set(
          box.weekday,
          (columns.get(box.weekday) ?? new Set()).add(box.left)
        );
        expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
      }
      expect(columns.size).toBeGreaterThan(1);
      for (const lefts of columns.values()) expect(lefts.size).toBe(1);
      // 每一週一列。
      expect(new Set(boxes.map((box) => box.top)).size).toBeGreaterThan(1);
      await expect(page.locator('[data-slot-date="2030-10-18"]')).toContainText(
        '剩 2'
      );
      await expect(days.filter({ hasText: '剩' })).toHaveCount(1);
      // 選中的那天多一個勾，也不會把那一列撐高。
      const day = page.locator('[data-slot-date="2030-10-24"]');
      const before = (await day.boundingBox())!.height;
      await day.click();
      await expect(day).toHaveAttribute('aria-selected', 'true');
      expect((await day.boundingBox())!.height).toBe(before);
      await expect(days.filter({ hasText: '時段' })).toHaveCount(0);
      await expect(days.first()).toHaveAccessibleName(/星期.，\d+ 個時段$/);
    });

  test('一週七天都有時段時，320 寬也排得下', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 700 });
    await page.clock.setFixedTime(new Date('2030-10-15T09:00:00+08:00'));
    const slots = [21, 22, 23, 24, 25, 26, 27].map((day) => ({
      slotId: `slot_${day}`,
      kind: 'initial',
      startsAt: new Date(`2030-10-${day}T12:00:00+08:00`).toISOString(),
      available: true
    }));
    await stubV1(page, { slots }, 'closed');
    await page.goto('/booking?internalTestBooking=1');
    await styled(page, 'patient-brand');
    await openPatientSlotStep(page);
    const strip = page.locator('#patient-slot-dates');
    await expect(strip.getByRole('tab')).toHaveCount(7);
    expect(
      await strip.evaluate((node) => node.scrollWidth - node.clientWidth)
    ).toBeLessThanOrEqual(1);
    await expect(strip.getByRole('tab').last()).toBeInViewport({ ratio: 1 });
    // 只有月底有時段時，日期也緊接在星期下面，前幾週不留空白。
    const [label, first] = await Promise.all([
      strip.locator('span').first().boundingBox(),
      strip.getByRole('tab').first().boundingBox()
    ]);
    expect(first!.y - (label!.y + label!.height)).toBeLessThanOrEqual(12);
    // 字放大兩倍：每一格都裝得下自己的字，日期區自己橫捲，整頁不橫捲。
    await doubleText(page);
    expect(
      await strip
        .getByRole('tab')
        .evaluateAll(
          (tabs) =>
            tabs.filter((tab) => tab.scrollWidth > tab.clientWidth).length
        )
    ).toBe(0);
    expect(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth
      )
    ).toBeLessThanOrEqual(0);
    // 往中間捲：貼著右緣停時，捲動取整數會差不到 0.5px。
    await strip
      .getByRole('tab')
      .last()
      .evaluate((tab) => tab.scrollIntoView({ inline: 'center' }));
    await expect(strip.getByRole('tab').last()).toBeInViewport({ ratio: 1 });
  });

  test('回診結果不明後重新確認身分，同樣的內容是新的請求：被拒絕後仍說前一次可能已經建立', async ({
    page,
    context
  }) => {
    const returnLookup: ReturnLookupStub = {
      outcome: 'schedule',
      sessionId: 'return_session_1'
    };
    await stubV1(
      page,
      {
        slots: [
          {
            slotId: SLOT,
            kind: 'follow_up',
            startsAt: upcomingIso(48),
            available: true
          }
        ]
      },
      'closed',
      {},
      { returnLookup }
    );
    const keys = await answerCreates(page, [[503], [400, 'VALIDATION_FAILED']]);
    await page.goto('/booking?internalTestBooking=1');
    await startVerifiedReturnBooking(page);
    await page.locator(`[data-patient-slot="${SLOT}"]`).click();
    const status = page.locator('#patient-submit-status');
    const submit = page.locator('#confirm-patient-booking');
    await page.locator('#synthetic-confirmation').check();
    await submit.click();
    await expect(status).toContainText('還不確定有沒有約成');
    returnLookup.sessionId = 'return_session_2';
    await startVerifiedReturnBooking(page);
    await page.locator(`[data-patient-slot="${SLOT}"]`).click();
    await submit.click();
    await expect(status).toContainText(EARLIER);
    expect(new Set(keys).size).toBe(2);
    await context.setOffline(true);
    await submit.click();
    await expect(status).toContainText(EARLIER);
  });

  // web-patient-10、11：查詢視窗。
  test('查詢欄寫明電話怎麼填；關掉再打開不留上次的錯誤', async ({ page }) => {
    await stubV1(page, 'closed', 'closed');
    await page.route('**/v1/return-lookup', (route) =>
      route.fulfill({ status: 404, json: { error: { code: 'NOT_FOUND' } } })
    );
    await page.goto('/booking?internalTestBooking=1');
    await page.locator('#booking-management-open').click();
    await expect(
      page.locator('#booking-lookup-phone')
    ).toHaveAccessibleDescription('填預約時留的電話');
    await page.locator('#booking-management-close').click();
    await verifyReturnPatient(page);
    const status = page.locator('#booking-lookup-status');
    await expect(status).toContainText('找不到符合的預約');
    await page.locator('#booking-management-close').click();
    await page.locator('#booking-management-open').click();
    await expect(status).toBeHidden();
    await expect(status).toBeEmpty();
  });

  // web-patient-11：處理過的錯誤要收掉。
  test('時段被搶後改選別的時段，回到選時段或第一步都不再看到舊錯誤', async ({
    page
  }) => {
    const slots = [48, 72].map((hours, index) => ({
      slotId: `slot_${index}`,
      kind: 'initial',
      startsAt: upcomingIso(hours),
      available: true
    }));
    await stubV1(page, { slots }, 'closed');
    await page.route('**/v1/bookings', (route) =>
      route.request().method() === 'POST'
        ? route.fulfill({
            status: 409,
            json: {
              error: {
                code: 'CONFLICT',
                message: '這個時段剛被預約走或已無法預約，請另選時段。'
              }
            }
          })
        : route.fallback()
    );
    await page.goto('/booking?internalTestBooking=1');
    await openPatientSlotStep(page);
    await page.locator('[data-patient-slot]').first().click();
    await fillPatientCreateForm(page);
    await page.locator('#confirm-patient-booking').click();
    const status = page.locator('#patient-read-status');
    await expect(status).toContainText('請選別的');
    await page.locator('[data-slot-date]').last().click();
    await page.locator('[data-patient-slot]').first().click();
    await page.locator('[data-booking-back="2"]').click();
    await expect(status).toBeHidden();
    await page.locator('[data-booking-back="1"]').click();
    await expect(page.locator('#patient-status')).not.toContainText('請選別的');
  });

  // web-patient-2：線上預約不存這一項，就不要讓客人勾。
  test('線上預約看不到「希望當日接受手術」', async ({ page }) => {
    await stubV1(page, slotsOf(true, upcomingIso(48)), 'closed');
    await reachSubmit(page);
    await expect(page.locator('#patient-note')).toBeVisible();
    await expect(page.getByRole('group', { name: '關於這次門診' })).toHaveCount(
      0
    );
    await expect(page.getByText('希望當日接受手術')).toHaveCount(0);
  });

  // #679 審查 S-2：不是時段被搶的 CONFLICT，保留已選時段、留在步驟三，並提示可來電。
  test('a non-slot conflict on submit keeps the chosen slot and offers the phone', async ({
    page
  }) => {
    const startsAt = upcomingIso(48);
    await stubV1(page, slotsOf(true, startsAt), 'closed');
    const sentSlots: unknown[] = [];
    await page.route('**/v1/bookings', (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      sentSlots.push(
        (route.request().postDataJSON() as { slotId?: unknown }).slotId
      );
      return route.fulfill({
        status: 409,
        json: {
          error: {
            code: 'CONFLICT',
            message: '資料狀態已變更，請重新整理後再試。'
          }
        }
      });
    });
    await reachSubmit(page);
    await page.locator('#confirm-patient-booking').click();
    await expect(page.locator('#patient-submit-status')).toContainText(
      '這次無法在網路上完成預約，請來電由櫃台協助。'
    );
    await expect(page.locator('body')).toHaveAttribute(
      'data-booking-flow-step',
      '3'
    );
    await page.locator('#confirm-patient-booking').click();
    await expect.poll(() => sentSlots.length).toBe(2);
    expect(sentSlots[1]).toBe(sentSlots[0]);
  });

  // booking-6：完成頁只寫日期時間，不寫預約末碼（2026-12-17）與台北時間（PATIENT-COPY-2026-12-26）。
  test('the success page shows only the time, no time zone and no booking code', async ({
    page
  }) => {
    const startsAt = upcomingIso(48);
    await stubV1(page, slotsOf(true, startsAt), {
      appointmentId: 'appointment_api_0042',
      status: 'confirmed',
      startsAt,
      endsAt: upcomingIso(48.5)
    });
    await reachSubmit(page);
    await page.locator('#confirm-patient-booking').click();
    await expect(page.locator('#booking-result')).toHaveText(
      /星期.\s*\d{1,2}:\d{2}$/
    );
    await expect(page.locator('[data-booking-result]')).not.toContainText(
      '預約末碼'
    );
    await expect(page.locator('#patient-status')).not.toContainText('預約末碼');
  });

  // booking-7＋A8：JS 在跑卻載入失敗。
  test('a failed load shows Chinese text with the phone, no JavaScript fallback and a one-line retry', async ({
    page
  }) => {
    await page.setViewportSize({ width: 390, height: 664 });
    await page.route('**/v1/**', (route) => route.abort());
    await page.goto('/booking?internalTestBooking=1');
    await styled(page, 'patient-brand');
    const status = page.locator('#patient-status');
    await expect(status).toContainText('現在讀不到可以約的時間');
    await expect(status.locator('a[href="tel:+886225771314"]')).toBeVisible();
    await expect(status).not.toContainText('Failed to fetch');
    await expect(status).toBeVisible();
    await expect(page.locator('#booking-fallback')).toBeHidden();
    expect(await page.locator('body').innerText()).not.toContain('JavaScript');
    const retry = status.locator('.inline-retry');
    await expect(retry).toBeVisible();
    const box = (await retry.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeLessThan(60);
    // 讀不到只說一次：回診那一列不再重複（Q3）。
    await expect(page.locator('#follow-up-choice-status')).toBeEmpty();
  });

  test('loading shows one sentence with the phone instead of a blank page', async ({
    page
  }) => {
    await page.route('**/v1/**', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await route.abort();
    });
    await page.goto('/booking?internalTestBooking=1');
    // 載入說明只寫在看診項目那顆按鈕的位置；讀完換成「選時段」，不造成位移。
    const hint = page
      .locator('#patient-services')
      .getByText('載入中', { exact: true });
    await expect(hint).toHaveCount(1);
    await expect(hint).toBeVisible();
    await expect(page.locator('#follow-up-choice-status')).toBeEmpty();
    await expect(page.locator('#booking-fallback')).toBeHidden();
  });

  // web-booking-1-3：服務錯誤不是「查無預約」。
  test('a lookup service error is not reported as no matching booking', async ({
    page
  }) => {
    await stubV1(page, 'closed', 'closed');
    await page.route('**/v1/return-lookup', (route) =>
      route.fulfill({
        status: 503,
        json: { error: { code: 'SERVICE_UNAVAILABLE' } }
      })
    );
    await page.goto('/booking?internalTestBooking=1');
    await verifyReturnPatient(page);
    const status = page.locator('#booking-lookup-status');
    await expect(status).toContainText('服務暫時無法使用', { timeout: 20_000 });
    await expect(status).not.toContainText('找不到符合');
  });

  // F-1201-11 / F-W12-15：確認後帶入的電話與生日只在回診流程內有效；身分過期就清掉。
  test('verified return identity prefills contact fields and clears them when the session expires', async ({
    page
  }) => {
    const startsAt = upcomingIso(48);
    await stubV1(
      page,
      {
        slots: [{ slotId: SLOT, kind: 'follow_up', startsAt, available: true }]
      },
      'closed',
      {},
      {
        returnLookup: { outcome: 'schedule', sessionId: 'return_session_e3' }
      }
    );
    await page.goto('/booking?internalTestBooking=1');
    await startVerifiedReturnBooking(page);
    await expect(page.locator(`[data-patient-slot="${SLOT}"]`)).toBeVisible();
    await expect(page.locator('#patient-phone')).toHaveValue('0912000001');
    await expect(page.locator('#patient-birth-month')).toHaveValue('01');
    await page.locator(`[data-patient-slot="${SLOT}"]`).click();
    await page.evaluate(() => sessionStorage.removeItem('itrs'));
    await page.locator('#synthetic-confirmation').check();
    await page.locator('#confirm-patient-booking').click();
    await expect(page.locator('#patient-status')).toContainText(
      '過太久了，請重新查詢'
    );
    await expect(page.locator('#patient-phone')).toHaveValue('');
    await expect(page.locator('#patient-birth-month')).toHaveValue('');
    await expect(page.locator('#patient-birth-day')).toHaveValue('');
  });

  // F-W12-15：回診驗證後，下一個人再送一次沒通過的查詢（流程切回初診），
  // 不得把前一位的電話與生日留在初診表單。
  test('a failed second lookup after return verification leaves no carried contact in the initial form', async ({
    page
  }) => {
    const startsAt = upcomingIso(48);
    await stubV1(
      page,
      {
        slots: [{ slotId: SLOT, kind: 'follow_up', startsAt, available: true }]
      },
      'closed',
      {},
      {
        returnLookup: { outcome: 'schedule', sessionId: 'return_session_e3' }
      }
    );
    await page.goto('/booking?internalTestBooking=1');
    await startVerifiedReturnBooking(page);
    await expect(page.locator('#patient-phone')).toHaveValue('0912000001');
    // 後註冊的 route 優先：第二次查詢不通過，dialog 留著、顯示通用的查無訊息。
    await page.route('**/v1/return-lookup', (route) =>
      route.fulfill({ status: 404, json: { error: { code: 'NOT_FOUND' } } })
    );
    await page.locator('#booking-management-open').click();
    await page.locator('#booking-lookup-phone').fill('0912000002');
    await page.locator('#booking-lookup-birth-month').fill('02');
    await page.locator('#booking-lookup-birth-day').fill('20');
    await page.locator('#booking-lookup-form button[type="submit"]').click();
    await expect(page.locator('#booking-lookup-status')).toContainText(
      '找不到符合的預約'
    );
    await page.locator('#booking-management-close').click();
    await expect(page.locator('#patient-phone')).toHaveValue('');
    await expect(page.locator('#patient-birth-month')).toHaveValue('');
    await expect(page.locator('#patient-birth-day')).toHaveValue('');
  });

  test('clears the note when a return booking starts and after it succeeds', async ({
    page
  }) => {
    const posted = await stubV1(
      page,
      {
        slots: [
          {
            slotId: 'slot_first',
            kind: 'initial',
            startsAt: upcomingIso(24),
            available: true
          },
          {
            slotId: SLOT,
            kind: 'follow_up',
            startsAt: upcomingIso(48),
            available: true
          }
        ]
      },
      {
        appointmentId: 'appointment_api_001',
        status: 'confirmed',
        startsAt: upcomingIso(48),
        endsAt: upcomingIso(48.5)
      },
      {},
      {
        returnLookup: { outcome: 'schedule', sessionId: 'return_session_e3' }
      }
    );
    await page.goto('/booking?internalTestBooking=1');
    await page.locator('[data-booking-type="initial"]').click();
    await page.locator('#patient-services [data-service]').first().click();
    await page.locator('[data-patient-slot="slot_first"]').click();
    const note = page.locator('#patient-note');
    await note.fill('合成備註');

    await startVerifiedReturnBooking(page);
    await expect(note).toHaveValue('');
    // 再查一次但查不到＝離開查詢到的人：備註清掉。
    await page.locator(`[data-patient-slot="${SLOT}"]`).click();
    await note.fill('合成備註');
    await page.route(
      '**/v1/return-lookup',
      (route) =>
        route.fulfill({ status: 404, json: { error: { code: 'NOT_FOUND' } } }),
      { times: 1 }
    );
    await verifyReturnPatient(page);
    await expect(page.locator('#booking-lookup-status')).toContainText(
      '找不到符合的預約'
    );
    await page.locator('#booking-management-close').click();
    await expect(note).toHaveValue('');
    await startVerifiedReturnBooking(page);
    await page.locator(`[data-patient-slot="${SLOT}"]`).click();
    await note.fill('合成回診備註');
    await page.locator('#synthetic-confirmation').check();
    await page.locator('#confirm-patient-booking').click();
    await expect.poll(() => posted.body?.patientNote).toBe('合成回診備註');
    await expect(note).toHaveValue('');
  });

  // 查詢卡（沒有項目名稱的線上卡）：焦點、確認句、失敗訊息。
  async function openOnlineCard(
    page: Page,
    mutations: Parameters<typeof stubV1>[3] = {}
  ) {
    const startsAt = upcomingIso(48);
    await stubV1(
      page,
      {
        slots: [
          { slotId: 'slot_cur', kind: 'follow_up', startsAt, available: true },
          {
            slotId: 'slot_alt',
            kind: 'follow_up',
            startsAt: upcomingIso(72),
            available: true
          }
        ]
      },
      'closed',
      mutations,
      {
        returnLookup: {
          outcome: 'existing',
          sessionId: 'return_session_card',
          appointmentId: 'appointment_card_0007',
          startsAt
        },
        getBooking: {
          appointmentId: 'appointment_card_0007',
          status: 'confirmed',
          startsAt,
          bookingKind: 'follow_up',
          slotId: 'slot_cur'
        }
      }
    );
    await page.goto('/booking?internalTestBooking=1');
    await verifyReturnPatient(page);
    await expect(page.locator('.booking-lookup-card')).toBeVisible();
  }

  test('lookup, reschedule and cancel each end with focus on the result; empty item labels leave no stray separators', async ({
    page
  }) => {
    await openOnlineCard(page, {
      reschedule: {
        appointmentId: 'appointment_card_0007',
        status: 'confirmed',
        startsAt: upcomingIso(72)
      },
      cancel: {
        appointmentId: 'appointment_card_0007',
        status: 'cancelled',
        startsAt: upcomingIso(72)
      }
    });
    const status = page.locator('#booking-lookup-status');
    await expect(page.locator('.booking-lookup-card')).toBeFocused();
    const card = page.locator('.booking-lookup-card');
    await expect(card).toContainText('回診');
    expect((await card.innerText()).replace(/\s+/g, ' ')).not.toMatch(/·\s/);
    // PATIENT-COPY-2026-12-26：客人看不到預約末碼；「找到 1 筆」只給報讀軟體。
    await expect(card).not.toContainText(/末碼|0007/);
    // 查詢說明裡的診所電話可以直接撥。
    await expect(
      page.locator('#booking-lookup-guidance a[href="tel:+886225771314"]')
    ).toHaveText('02-2577-1314');

    await pickRescheduleSlot(page, 'slot_alt');
    const confirm = page.locator('.confirm-dialog');
    await expect(confirm).toContainText(
      /原本：\d+月\d+日（.） \d{2}:\d{2} 的回診\s*改到：\d+月\d+日（.） \d{2}:\d{2}/
    );
    expect(await confirm.innerText()).not.toMatch(/ · |，？/);
    await expect(confirm).not.toContainText('，？');
    await confirm.getByRole('button', { name: '確認改期' }).click();
    await expect(status).toContainText('預約已改期');
    await expect(page.locator('.booking-lookup-card')).toBeFocused();

    await page.locator('[data-managed-cancel]').click();
    await expect(confirm).not.toContainText(/，\s*？/);
    await confirm.getByRole('button', { name: '確認取消' }).click();
    await expect(status).toContainText('預約已取消');
    await expect(page.locator('.booking-lookup-card')).toBeFocused();
  });

  // web-booking-1-4：暫時性錯誤與名額被搶不再說「請來電」。
  test('reschedule and cancel failures show the server reason, not a blanket call-us message', async ({
    page
  }) => {
    await openOnlineCard(page, { reschedule: 'closed', cancel: 'closed' });
    const status = page.locator('#booking-lookup-status');
    await pickRescheduleSlot(page, 'slot_alt');
    await page
      .locator('.confirm-dialog')
      .getByRole('button', { name: '確認改期' })
      .click();
    await expect(status).toContainText('服務暫時無法使用', { timeout: 20_000 });
    await expect(status).not.toContainText('請來電');
    await expect(page.locator('.booking-lookup-card')).toBeFocused();

    // 月曆還開著可以改挑別的時段；要取消先按「返回」。
    await page.getByRole('button', { name: '返回', exact: true }).click();
    await page.locator('[data-managed-cancel]').click();
    await page
      .locator('.confirm-dialog')
      .getByRole('button', { name: '確認取消' })
      .click();
    await expect(status).toContainText('服務暫時無法使用', { timeout: 20_000 });
    await expect(status).not.toContainText('請來電');
  });

  test('a slot taken during reschedule is reported and removed from the selector', async ({
    page
  }) => {
    await openOnlineCard(page, { reschedule: 'closed' });
    let taken = false;
    await page.route('**/v1/slots**', (route) =>
      taken && route.request().method() === 'GET'
        ? route.fulfill({
            json: {
              slots: [
                {
                  slotId: 'slot_alt',
                  kind: 'follow_up',
                  startsAt: upcomingIso(72),
                  available: false
                }
              ]
            }
          })
        : route.fallback()
    );
    await page.route('**/v1/bookings/*/reschedule', (route) => {
      taken = true;
      return route.fulfill({
        status: 409,
        json: {
          error: {
            code: 'CONFLICT',
            message: '這個時段剛被預約走或已無法預約，請另選時段。'
          }
        }
      });
    });
    await pickRescheduleSlot(page, 'slot_alt');
    await page
      .locator('.confirm-dialog')
      .getByRole('button', { name: '確認改期' })
      .click();
    await expect(page.locator('#booking-lookup-status')).toHaveText(
      '這個時段不能約了，請選別的。'
    );
    await expect(page.locator('[data-managed-reschedule]')).toHaveCount(0);
  });
  // S2：fetch 斷線（connectionreset）要和 5xx 一樣是「結果不明」，三條路徑。
  test('a connection reset on create says it cannot be confirmed and offers retry', async ({
    page
  }) => {
    await stubV1(page, slotsOf(true, upcomingIso(48)), 'closed');
    await page.route('**/v1/bookings', (route) =>
      route.request().method() === 'POST'
        ? route.abort('connectionreset')
        : route.fallback()
    );
    await reachSubmit(page);
    await page.locator('#confirm-patient-booking').click();
    const status = page.locator('#patient-submit-status');
    await expect(status).toContainText('還不確定有沒有約成');
    await expect(status.locator('.inline-retry')).toBeVisible();
    await expect(status).not.toContainText('未送出預約');
  });

  test('a connection reset on lookup is not "no matching booking"', async ({
    page
  }) => {
    await stubV1(page, 'closed', 'closed');
    await page.route('**/v1/return-lookup', (route) =>
      route.abort('connectionreset')
    );
    await page.goto('/booking?internalTestBooking=1');
    await verifyReturnPatient(page);
    const status = page.locator('#booking-lookup-status');
    await expect(status).toContainText('目前無法連線');
    await expect(status).not.toContainText('找不到符合');
    await expect(status.locator('.inline-retry')).toBeVisible();
  });

  test('a connection reset on cancel does not tell the patient to call', async ({
    page
  }) => {
    await openOnlineCard(page, { cancel: 'closed' });
    await page.route('**/v1/bookings/*/cancel', (route) =>
      route.abort('connectionreset')
    );
    await page.locator('[data-managed-cancel]').click();
    await page
      .locator('.confirm-dialog')
      .getByRole('button', { name: '確認取消' })
      .click();
    const status = page.locator('#booking-lookup-status');
    await expect(status).toContainText('目前無法連線');
    await expect(status).not.toContainText('請來電');
  });

  // S1：回診可以走查詢路徑。
  test('an uncertain follow-up create may point to the lookup', async ({
    page
  }) => {
    const startsAt = upcomingIso(48);
    await stubV1(
      page,
      {
        slots: [{ slotId: SLOT, kind: 'follow_up', startsAt, available: true }]
      },
      'closed',
      {},
      { returnLookup: { outcome: 'schedule', sessionId: 'return_session_e3' } }
    );
    await page.goto('/booking?internalTestBooking=1');
    await startVerifiedReturnBooking(page);
    await page.locator(`[data-patient-slot="${SLOT}"]`).click();
    await page.locator('#synthetic-confirmation').check();
    await page.locator('#confirm-patient-booking').click();
    await expect(page.locator('#patient-submit-status')).toContainText(
      '查詢／取消回診'
    );
  });

  // S3：只有「請另選時段」這類 CONFLICT 顯示伺服器訊息，其餘（例如截止後）請來電。
  test('a non-slot conflict on cancel still tells the patient to call', async ({
    page
  }) => {
    await openOnlineCard(page, { cancel: 'closed' });
    await page.route('**/v1/bookings/*/cancel', (route) =>
      route.fulfill({
        status: 409,
        json: {
          error: {
            code: 'CONFLICT',
            message: '資料狀態已變更，請重新整理後再試。'
          }
        }
      })
    );
    await page.locator('[data-managed-cancel]').click();
    await page
      .locator('.confirm-dialog')
      .getByRole('button', { name: '確認取消' })
      .click();
    await expect(page.locator('#booking-lookup-status')).toContainText(
      '請來電'
    );
  });

  // S4：資料到達前後不能位移（線上模式 /v1 延遲 2.5 秒）。
  for (const [width, height] of [
    [390, 844],
    [1280, 800]
  ] as const) {
    test(`loading then data arriving shifts the layout by at most 0.01 at ${width}px`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height });
      await page.addInitScript(() => {
        (window as unknown as { __cls: number }).__cls = 0;
        new PerformanceObserver((list) => {
          for (const entry of list.getEntries() as Array<
            PerformanceEntry & { value: number; hadRecentInput: boolean }
          >)
            if (!entry.hadRecentInput)
              (window as unknown as { __cls: number }).__cls += entry.value;
        }).observe({ type: 'layout-shift', buffered: true });
      });
      await stubV1(page, slotsOf(true, upcomingIso(48)), 'closed');
      await page.route('**/v1/**', async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 2500));
        await route.fallback();
      });
      await page.goto('/booking?internalTestBooking=1');
      await expect(page.locator('[data-booking-type="initial"]')).toBeEnabled({
        timeout: 15_000
      });
      await page.waitForTimeout(800);
      const cls = await page.evaluate(
        () => (window as unknown as { __cls: number }).__cls
      );
      expect(cls).toBeLessThanOrEqual(0.01);
    });
  }

  // S5：聯絡模組載入失敗時仍要有可撥的電話。
  test('a blocked contact module still leaves a tel link on step 3', async ({
    page
  }) => {
    await stubV1(page, slotsOf(true, upcomingIso(48)), 'closed');
    await page.route(/\/modules\/patient-contact/, (route) => route.abort());
    await reachSubmit(page);
    await expect(
      page.locator('#patient-contact-options a[href="tel:+886225771314"]')
    ).toBeVisible();
  });

  test('a blocked contact module still leaves a tel link on the cutoff card', async ({
    page
  }) => {
    await page.clock.setFixedTime(new Date('2030-01-02T12:00:00+08:00'));
    const startsAt = '2030-01-02T07:00:00.000Z';
    await stubV1(
      page,
      'closed',
      'closed',
      {},
      {
        returnLookup: {
          outcome: 'existing',
          sessionId: 'return_session_cutoff',
          appointmentId: 'appointment_cut_0009',
          startsAt
        },
        getBooking: {
          appointmentId: 'appointment_cut_0009',
          status: 'confirmed',
          startsAt,
          bookingKind: 'follow_up',
          slotId: 'slot_cut'
        }
      }
    );
    await page.route(/\/modules\/patient-contact/, (route) => route.abort());
    await page.goto('/booking?internalTestBooking=1');
    await verifyReturnPatient(page);
    await expect(
      page.locator(
        '#booking-lookup-results .booking-cancel-contact a[href="tel:+886225771314"]'
      )
    ).toBeVisible();
  });

  test('a blocked cards module says so with a tel link instead of an empty result', async ({
    page
  }) => {
    await stubV1(
      page,
      'closed',
      'closed',
      {},
      {
        returnLookup: {
          outcome: 'schedule',
          sessionId: 'return_session_cards'
        }
      }
    );
    await page.route(/\/modules\/patient-managed-actions/, (route) =>
      route.abort()
    );
    await page.goto('/booking?internalTestBooking=1');
    await verifyReturnPatient(page);
    const status = page.locator('#booking-lookup-status');
    await expect(status).toContainText('無法顯示預約內容');
    await expect(status.locator('a[href="tel:+886225771314"]')).toBeVisible();
  });

  // 動態匯入沒有逾時：卡片檔停在半路時，查詢仍要先回報結果，卡片到了再補畫。
  test('a stalled cards module neither holds back the result nor touches a later lookup', async ({
    page
  }) => {
    await stubV1(
      page,
      'closed',
      'closed',
      {},
      {
        returnLookup: {
          outcome: 'schedule',
          sessionId: 'return_session_cards'
        }
      }
    );
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    await page.route(/\/modules\/patient-managed-actions/, async (route) => {
      await released;
      await route.continue();
    });
    await page.goto('/booking?internalTestBooking=1');
    await verifyReturnPatient(page);
    const status = page.locator('#booking-lookup-status');
    const card = page.locator('.booking-lookup-card');
    await expect(status).toHaveText('找到您的回診資料。', { timeout: 10_000 });
    await expect(card).toHaveCount(0);

    // 後一次查詢漏填生日：前一次的卡片到了也不能畫回來。
    await page.locator('#booking-lookup-birth-day').fill('');
    await page.locator('#booking-lookup-form button[type="submit"]').click();
    await expect(status).toHaveText('請填寫出生的日期。');
    const arrived = page.waitForResponse(/\/modules\/patient-managed-actions/);
    release();
    const url = (await arrived).url();
    await page.evaluate((source) => import(source), url);
    await expect(status).toHaveText('請填寫出生的日期。');
    await expect(card).toHaveCount(0);

    await page.locator('#booking-lookup-birth-day').fill('15');
    await page.locator('#booking-lookup-form button[type="submit"]').click();
    await expect(card).toBeVisible();
  });

  test('cards that arrive late are drawn under the result message', async ({
    page
  }) => {
    await stubV1(
      page,
      'closed',
      'closed',
      {},
      {
        returnLookup: {
          outcome: 'schedule',
          sessionId: 'return_session_cards'
        }
      }
    );
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    await page.route(/\/modules\/patient-managed-actions/, async (route) => {
      await released;
      await route.continue();
    });
    await page.goto('/booking?internalTestBooking=1');
    await verifyReturnPatient(page);
    const status = page.locator('#booking-lookup-status');
    await expect(status).toHaveText('找到您的回診資料。', { timeout: 10_000 });
    release();
    await expect(page.locator('.booking-lookup-card')).toBeVisible();
    await expect(status).toHaveText('找到您的回診資料。');
  });

  // OWNER-ANSWERS-2026-12-27：手機自動填入的 +886 先換成 09 查；預約時就留 +886
  // 的外國籍客人，換掉會查不到，要再用他打的號碼查一次。
  // 他打的寫法伺服器不一定收，所以先整理過才送；欄位照他打的留著。
  for (const {
    name,
    typed = '+886.912.000.001',
    stored,
    limited,
    asked,
    says
  } of [
    {
      name: '打 0912.000.001，只查一次',
      typed: '0912.000.001',
      stored: '0912000001',
      limited: false,
      asked: ['0912000001'],
      says: '找到您的回診資料'
    },
    {
      name: '存 09',
      stored: '0912000001',
      limited: false,
      asked: ['0912000001'],
      says: '找到您的回診資料'
    },
    {
      name: '存 +886',
      stored: '+886912000001',
      limited: false,
      asked: ['0912000001', '+886912000001'],
      says: '找到您的回診資料'
    },
    {
      name: '存 +886，09 已經查太多次',
      stored: '+886912000001',
      limited: true,
      asked: ['0912000001', '+886912000001'],
      says: '找到您的回診資料'
    },
    {
      name: '兩個都沒有',
      stored: undefined,
      limited: false,
      asked: ['0912000001', '+886912000001'],
      says: '找不到'
    },
    {
      name: '兩個都沒有，09 已經查太多次',
      stored: undefined,
      limited: true,
      asked: ['0912000001', '+886912000001'],
      says: '操作過於頻繁'
    }
  ])
    test(`查詢回診的電話寫法：${name}`, async ({ page }) => {
      await stubV1(page, bothKinds);
      const phones: string[] = [];
      await page.route('**/v1/return-lookup', (route) => {
        const { phone } = route.request().postDataJSON() as { phone: string };
        phones.push(phone);
        return phone === stored
          ? route.fulfill({
              json: {
                outcome: 'schedule',
                sessionId: 'return_session_886',
                maskedName: '測○甲',
                expiresAt: upcomingIso(0.25)
              }
            })
          : limited && phone === '0912000001'
            ? route.fulfill({
                status: 429,
                json: {
                  error: {
                    code: 'RATE_LIMITED',
                    message: '操作過於頻繁，請稍後再試。'
                  }
                }
              })
            : route.fulfill({
                status: 404,
                json: {
                  error: { code: 'NOT_FOUND', message: '找不到指定的資料。' }
                }
              });
      });
      await page.goto('/booking?internalTestBooking=1');
      await page.locator('#booking-management-open').click();
      const status = page.locator('#booking-lookup-status');
      const submit = page.locator('#booking-lookup-form button[type="submit"]');
      const field = page.locator('#booking-lookup-phone');
      await field.fill(typed);
      // 先漏填生日：第二次按的時候，還要記得他打的是什麼。
      await submit.click();
      await expect(status).toHaveText('請填寫出生的月份。');
      await page.locator('#booking-lookup-birth-month').fill('01');
      await page.locator('#booking-lookup-birth-day').fill('15');
      await submit.click();
      await expect(status).toContainText(says);
      expect(phones).toEqual(asked);
      await expect(field).toHaveValue(typed);
      if (stored === undefined) return;
      // 接著約回診，帶的是查得到的那一種寫法。
      await page.getByRole('button', { name: '預約回診時段' }).click();
      await expect(page.locator('#patient-phone')).toHaveValue(stored);
    });

  // 第二次查詢遇到服務問題，不能說成找不到；「重試」從頭再查，帶出的是這次查到的寫法。
  test('查詢回診填 +886 的手機：第二次查詢遇到服務問題，重試後改由 09 查到', async ({
    page
  }) => {
    await stubV1(page, bothKinds);
    const phones: string[] = [];
    const answers: [number, string, string][] = [
      [429, 'RATE_LIMITED', '操作過於頻繁，請稍後再試。'],
      [503, 'SERVICE_UNAVAILABLE', '服務暫時無法使用，請稍後再試。']
    ];
    await page.route('**/v1/return-lookup', (route) => {
      phones.push((route.request().postDataJSON() as { phone: string }).phone);
      const answer = answers.shift();
      return answer === undefined
        ? route.fulfill({
            json: {
              outcome: 'schedule',
              sessionId: 'return_session_886',
              maskedName: '測○甲',
              expiresAt: upcomingIso(0.25)
            }
          })
        : route.fulfill({
            status: answer[0],
            json: { error: { code: answer[1], message: answer[2] } }
          });
    });
    await page.goto('/booking?internalTestBooking=1');
    await page.locator('#booking-management-open').click();
    await page.locator('#booking-lookup-phone').fill('+886 912 000 001');
    await page.locator('#booking-lookup-birth-month').fill('01');
    await page.locator('#booking-lookup-birth-day').fill('15');
    await page.locator('#booking-lookup-form button[type="submit"]').click();
    const status = page.locator('#booking-lookup-status');
    await expect(status).toContainText('服務暫時無法使用');
    await status.getByRole('button', { name: '重試' }).click();
    await expect(status).toContainText('找到您的回診資料');
    expect(phones).toEqual(['0912000001', '+886912000001', '0912000001']);
    await page.getByRole('button', { name: '預約回診時段' }).click();
    await expect(page.locator('#patient-phone')).toHaveValue('0912000001');
  });

  // 卡片的程式檔在沒有網路時抓失敗，瀏覽器會一直記得，之後查得到也畫不出來。
  test('沒有網路時按查詢，連上後按重試，卡片畫得出來', async ({
    page,
    context
  }) => {
    await stubV1(page, bothKinds, 'closed', {}, { returnLookup });
    await page.goto('/booking?internalTestBooking=1');
    await page.locator('#booking-management-open').click();
    await context.setOffline(true);
    await page.locator('#booking-lookup-phone').fill('0912000001');
    await page.locator('#booking-lookup-birth-month').fill('01');
    await page.locator('#booking-lookup-birth-day').fill('15');
    await page.locator('#booking-lookup-form button[type="submit"]').click();
    const status = page.locator('#booking-lookup-status');
    await expect(status).toContainText('沒有網路連線');
    await context.setOffline(false);
    await status.getByRole('button', { name: '重試' }).click();
    await expect(page.locator('.booking-lookup-card')).toBeVisible();
    await expect(status).toContainText('找到您的回診資料');
  });

  test('a failed lookup reports at once while the cards are still stalled', async ({
    page
  }) => {
    await stubV1(page, 'closed');
    await page.route('**/v1/return-lookup', (route) =>
      route.fulfill({
        status: 404,
        json: { error: { code: 'NOT_FOUND', message: '找不到指定的資料。' } }
      })
    );
    // 卡片檔永遠不回：失敗訊息不能等那 3 秒。
    await page.route(/\/modules\/patient-managed-actions/, () => {});
    await page.goto('/booking?internalTestBooking=1');
    await verifyReturnPatient(page);
    await expect(page.locator('#booking-lookup-status')).toContainText(
      '找不到',
      {
        timeout: 2_500
      }
    );
  });

  test('an existing booking is announced while the cards are still stalled', async ({
    page
  }) => {
    const startsAt = upcomingIso(48);
    const appointmentId = 'appointment_api_stalled';
    await stubV1(
      page,
      'closed',
      'closed',
      {},
      {
        returnLookup: {
          outcome: 'existing',
          sessionId: 'return_session_cards',
          appointmentId,
          startsAt
        },
        getBooking: {
          appointmentId,
          status: 'confirmed',
          startsAt,
          bookingKind: 'follow_up',
          slotId: 'slot_stalled'
        }
      }
    );
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    await page.route(/\/modules\/patient-managed-actions/, async (route) => {
      await released;
      await route.continue();
    });
    await page.goto('/booking?internalTestBooking=1');
    await verifyReturnPatient(page);
    await expect(page.locator('#booking-lookup-status')).toHaveText(
      '找到 1 筆預約。',
      { timeout: 10_000 }
    );
    release();
    await expect(page.locator('.booking-lookup-card')).toBeVisible();
  });

  test('cards that fail after the dialog was closed leave no error behind', async ({
    page
  }) => {
    await stubV1(
      page,
      'closed',
      'closed',
      {},
      {
        returnLookup: {
          outcome: 'schedule',
          sessionId: 'return_session_cards'
        }
      }
    );
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    await page.route(/\/modules\/patient-managed-actions/, async (route) => {
      await released;
      await route.abort();
    });
    await page.goto('/booking?internalTestBooking=1');
    await verifyReturnPatient(page);
    const status = page.locator('#booking-lookup-status');
    await expect(status).toHaveText('找到您的回診資料。', { timeout: 10_000 });
    await page.keyboard.press('Escape');
    await expect(page.locator('#booking-management-dialog')).toBeHidden();
    const failed = page.waitForEvent('requestfailed', (request) =>
      request.url().includes('/modules/patient-managed-actions')
    );
    release();
    await failed;
    // 讓載入失敗的 promise 先處理完，再確認訊息沒有被換成錯誤。
    await page.evaluate(() => new Promise((done) => setTimeout(done, 100)));
    await expect(status).toHaveText('找到您的回診資料。');
  });

  test('cards that arrive after the dialog was closed are not drawn', async ({
    page
  }) => {
    await stubV1(
      page,
      'closed',
      'closed',
      {},
      {
        returnLookup: {
          outcome: 'schedule',
          sessionId: 'return_session_cards'
        }
      }
    );
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    await page.route(/\/modules\/patient-managed-actions/, async (route) => {
      await released;
      await route.continue();
    });
    await page.goto('/booking?internalTestBooking=1');
    await verifyReturnPatient(page);
    await expect(page.locator('#booking-lookup-status')).toHaveText(
      '找到您的回診資料。',
      { timeout: 10_000 }
    );
    await page.keyboard.press('Escape');
    await expect(page.locator('#booking-management-dialog')).toBeHidden();
    const arrived = page.waitForResponse(/\/modules\/patient-managed-actions/);
    release();
    // 等模組真的執行完再看，否則卡片晚一步畫出來測試也會通過。
    const url = (await arrived).url();
    await page.evaluate((source) => import(source), url);
    await expect(page.locator('.booking-lookup-card')).toHaveCount(0);
  });

  // N7：成功頁列出初診或回診。
  test('the success page names the booking kind', async ({ page }) => {
    const startsAt = upcomingIso(48);
    await stubV1(page, slotsOf(true, startsAt), {
      appointmentId: 'appointment_api_0042',
      status: 'confirmed',
      startsAt,
      endsAt: upcomingIso(48.5)
    });
    await reachSubmit(page);
    await page.locator('#confirm-patient-booking').click();
    await expect(page.locator('#booking-result')).toHaveText(
      /星期.\s*\d{1,2}:\d{2}$/
    );
  });
  // 預約已成立：行事曆檔卡住時仍要看得到成功畫面，否則患者會以為沒約到。
  test('the success page appears while the calendar module is stalled', async ({
    page
  }) => {
    const startsAt = upcomingIso(48);
    await stubV1(page, slotsOf(true, startsAt), {
      appointmentId: 'appointment_api_0042',
      status: 'confirmed',
      startsAt,
      endsAt: upcomingIso(48.5)
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    await page.route(/\/modules\/calendar-export/, async (route) => {
      await released;
      await route.continue();
    });
    await reachSubmit(page);
    await page.locator('#confirm-patient-booking').click();
    await expect(page.locator('#booking-result')).toContainText(
      /星期.\s*\d{1,2}:\d{2}/,
      { timeout: 10_000 }
    );
    const reminder = page.locator('#booking-complete-reminder');
    await expect(page.locator('#add-to-google-calendar')).toBeHidden();
    await expect(reminder).toBeHidden();
    release();
    await expect(page.locator('#add-to-google-calendar')).toBeVisible();
    await expect(reminder).toHaveText('加入 Google 日曆，當天就會有提醒');
  });
  // 按鈕沒出現，就不能說加入之後會有提醒。
  test('the reminder line never shows without the calendar button', async ({
    page
  }) => {
    const startsAt = upcomingIso(48);
    await stubV1(page, slotsOf(true, startsAt), {
      appointmentId: 'appointment_api_0042',
      status: 'confirmed',
      startsAt,
      endsAt: upcomingIso(48.5)
    });
    await page.route(/\/modules\/calendar-export/, (route) => route.abort());
    await reachSubmit(page);
    await page.locator('#confirm-patient-booking').click();
    await expect(page.locator('#booking-complete-reminder')).toHaveText(
      '行事曆目前無法加入，請自行記下預約時間。'
    );
    await expect(page.locator('#add-to-google-calendar')).toBeHidden();
    await expect(page.locator('[data-booking-result]')).not.toContainText(
      '就會有提醒'
    );
  });
  // U1d：時段還在讀取時，看診項目也要馬上有反應，資料到齊後自動接著走。
  test('a service chosen while slots are loading is shown at once and the flow continues when they arrive', async ({
    page
  }) => {
    await stubV1(page, slotsOf(true, upcomingIso(48)), 'closed');
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/v1/slots', async (route) => {
      await released;
      await route.fallback();
    });
    await page.goto('/booking?internalTestBooking=1');
    const services = page.locator('#patient-services [data-service]');
    await expect(services.first()).toBeEnabled();
    // 掛號別按鈕的停用規則不變：回診狀態未知時不能猜。
    await expect(page.locator('[data-booking-type="initial"]')).toBeDisabled();
    await services.last().click();
    await services.first().click();
    await expect(services.first()).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#patient-status')).toContainText(
      '時段讀取中，請稍候'
    );
    await expect(page.locator('[data-booking-step="2"]')).toBeHidden();
    release();
    await expect(page.locator('[data-booking-step="2"]')).toBeVisible();
    // 期間改選以最後一次為準。
    await expect(services.first()).toHaveAttribute('aria-pressed', 'true');
  });

  test('slots still loading after ten seconds offer a reload button and the phone number', async ({
    page
  }) => {
    await stubV1(page, slotsOf(true, upcomingIso(48)), 'closed');
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/v1/slots', async (route) => {
      await released;
      await route.fallback();
    });
    await page.goto('/booking?internalTestBooking=1');
    await page.locator('#patient-services [data-service]').first().click();
    const status = page.locator('#patient-status');
    await expect(status).toContainText(
      /時段讀取較久\s*請按「重試」，或直接打電話給我們。/,
      { timeout: 15_000 }
    );
    // 先按「重試」（按鈕在放行前就在畫面上；放行後讀取成功，提示整段被換掉），
    // 再放行：新的讀取成功後接著走到選時段。
    await status.getByRole('button', { name: '重試' }).click();
    release();
    await expect(page.locator('[data-booking-step="2"]')).toBeVisible();
  });

  // 連線模組還沒載入時，重試不能改用只存瀏覽器的本機資料：那會顯示預約成功，
  // 診所卻收不到。重試改為重新載入頁面。
  test('a retry before the booking connection has loaded never falls back to browser-only data', async ({
    page
  }) => {
    await stubV1(page, slotsOf(true, upcomingIso(48)), 'closed');
    let stalled = true;
    let attempts = 0;
    await page.route(/internal-test-booking-transport/, async (route) => {
      attempts += 1;
      // 卡住的請求不回應；重新載入頁面時瀏覽器會自己取消它。
      if (!stalled) await route.continue();
    });
    // WebKit 的 load 事件會等這個模組，所以不等 load。
    await page.goto('/booking?internalTestBooking=1', { waitUntil: 'commit' });
    const service = page.locator('#patient-services [data-service]').first();
    await service.click();
    await expect(service).toBeFocused();
    const status = page.locator('#patient-status');
    await expect(status).toContainText('時段讀取較久', { timeout: 15_000 });
    expect(attempts).toBe(1);
    stalled = false;
    await status.getByRole('button', { name: '重試' }).click();
    await expect(status).toContainText('已載入診所發布的門診時段');
    expect(attempts).toBe(2);
    await expect(page.locator('[data-booking-step="1"]')).toBeVisible();
    await expect(page.locator('[data-booking-step="2"]')).toBeHidden();
  });

  test('a booking connection that fails to load keeps the items disabled and offers a retry', async ({
    page
  }) => {
    await stubV1(page, slotsOf(true, upcomingIso(48)), 'closed');
    let failing = true;
    await page.route(/internal-test-booking-transport/, (route) =>
      failing ? route.abort() : route.continue()
    );
    await page.goto('/booking?internalTestBooking=1');
    const status = page.locator('#patient-status');
    await expect(status).toContainText('現在讀不到可以約的時間');
    await expect(
      page.locator('#patient-services [data-service]').first()
    ).toBeDisabled();
    failing = false;
    await status.getByRole('button', { name: '重試' }).click();
    await expect(status).toContainText('已載入診所發布的門診時段');
  });

  // 讀取失敗後項目鈕停用、錯誤與「重試」一直看得到；重試成功後接著走到選時段，
  // 不停在第一步要人再點一次。
  test('a service chosen while slots load keeps the flow going after a failed read and a retry', async ({
    page
  }) => {
    const readFailures: Partial<Record<StateReadName, StateReadFailure>> = {
      slots: 503
    };
    await stubV1(
      page,
      slotsOf(true, upcomingIso(48)),
      'closed',
      {},
      { readFailures }
    );
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/v1/slots', async (route) => {
      await released;
      await route.fallback();
    });
    await page.goto('/booking?internalTestBooking=1');
    const services = page.locator('#patient-services [data-service]');
    await services.first().click();
    release();
    const status = page.locator('#patient-status');
    await expect(status).toContainText('現在讀不到可以約的時間');
    await expect(services.first()).toBeDisabled();
    // 讀取已失敗：不會有 10 秒提示蓋掉錯誤與電話，「重試」一直在。
    await page.waitForTimeout(11_000);
    await expect(status).toContainText('現在讀不到可以約的時間');
    await expect(status.getByRole('button', { name: '重試' })).toBeVisible();
    await expect(page.locator('[data-booking-step="2"]')).toBeHidden();
    delete readFailures.slots;
    await status.getByRole('button', { name: '重試' }).click();
    await expect(page.locator('[data-booking-step="2"]')).toBeVisible();
  });

  const CALENDAR_DETAILS =
    '請帶健保卡。沒帶先付費，補卡再退。要更改或取消，請來電 02-2577-1314。';
  // DEMO-FOLLOWUP-2026-12-15：Android 沒有 Google 日曆 App 時留在完成頁，只顯示一行提醒。
  test.describe('on an ordinary Android browser', () => {
    test.use({
      userAgent:
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36'
    });
    test('the calendar button opens the app in the same tab; the missing-app line shows without leaving the page', async ({
      page
    }) => {
      const startsAt = upcomingIso(48);
      await stubV1(page, slotsOf(true, startsAt), {
        appointmentId: 'appointment_api_0042',
        status: 'confirmed',
        startsAt,
        endsAt: upcomingIso(48.5)
      });
      await reachSubmit(page);
      await page.locator('#confirm-patient-booking').click();
      const link = page.locator('#add-to-google-calendar');
      await expect(link).toBeVisible();
      await expect(link).toHaveAttribute(
        'href',
        /^intent:\/\/calendar\.google\.com\/calendar\/render\?.*package=com\.google\.android\.calendar;/
      );
      await expect(link).toHaveAttribute('target', '_self');
      // 說明裡的標點不能把 intent 切斷：到 #Intent; 之前仍是完整的一條網址。
      const [head] = (await link.getAttribute('href'))!.split('#Intent;');
      expect(
        new URL(head!.replace('intent://', 'https://')).searchParams.get(
          'details'
        )
      ).toBe(CALENDAR_DETAILS);
      await expect(page.locator('#calendar-app-missing')).toBeHidden();
      // Chrome 找不到 App 時會導回 browser_fallback_url（本頁加這個 hash）。
      await page.evaluate(() => {
        window.location.hash = 'calendar-app-missing';
      });
      await expect(page.locator('#calendar-app-missing')).toHaveText(
        '沒有開啟 Google 日曆，請自行記下預約時間。'
      );
      await expect(page.locator('[data-booking-result]')).toBeVisible();
      expect(new URL(page.url()).hash).toBe('');
    });

    test('a reload that still carries the hash opens normally', async ({
      page
    }) => {
      await stubV1(page, slotsOf(true, upcomingIso(48)), 'closed');
      await page.goto('/booking?internalTestBooking=1#calendar-app-missing');
      await expect(page.locator('[data-booking-step="1"]')).toBeVisible();
      await expect(page.locator('#calendar-app-missing')).toBeHidden();
      expect(new URL(page.url()).hash).toBe('');
    });
  });

  test.describe('in an Android in-app browser', () => {
    test.use({
      userAgent:
        'Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0.0.0 Mobile Safari/537.36 Line/14.0.0'
    });
    test('the calendar button keeps the https link in a new tab', async ({
      page
    }) => {
      const startsAt = upcomingIso(48);
      await stubV1(page, slotsOf(true, startsAt), {
        appointmentId: 'appointment_api_0042',
        status: 'confirmed',
        startsAt,
        endsAt: upcomingIso(48.5)
      });
      await reachSubmit(page);
      await page.locator('#confirm-patient-booking').click();
      const link = page.locator('#add-to-google-calendar');
      await expect(link).toHaveAttribute(
        'href',
        /^https:\/\/calendar\.google\.com\/calendar\/render\?/
      );
      await expect(link).toHaveAttribute('target', '_blank');
      expect(
        new URL((await link.getAttribute('href'))!).searchParams.get('details')
      ).toBe(CALENDAR_DETAILS);
    });
  });

  // 盲測修正：完成頁不露出內部 id 的樣子（合成與正式 id 格式都要）；末碼已拿掉。
  for (const id of [
    'appointment_api_0042',
    '0f3b9c2d-77aa-4e10-9b1e-abc123def456'
  ]) {
    test(`the success page for ${id} shows no raw id or booking code`, async ({
      page
    }) => {
      const startsAt = upcomingIso(48);
      await stubV1(page, slotsOf(true, startsAt), {
        appointmentId: id,
        status: 'confirmed',
        startsAt,
        endsAt: upcomingIso(48.5)
      });
      await reachSubmit(page);
      await page.locator('#confirm-patient-booking').click();
      const result = page.locator('#booking-result');
      await expect(result).toHaveText(/星期.\s*\d{1,2}:\d{2}$/);
      expect(await result.innerText()).not.toMatch(/_|appointment|預約末碼/);
    });
  }

  // 真實 409 形狀：{ error: { code, message, reason } }。
  for (const [reason, message, shown] of [
    [
      'SLOT_TAKEN',
      '這個時段剛被預約走或已無法預約，請另選時段。',
      '沒約到：這個時段不能約了，請選別的。'
    ],
    [
      'SLOT_KIND_MISMATCH',
      '這個時段與掛號別不符，請改選對應的時段。',
      '未送出預約：這個時段與掛號別不符，請改選對應的時段。'
    ]
  ] as const) {
    test(`a ${reason} conflict returns to step 2 with the reason shown`, async ({
      page
    }) => {
      const startsAt = upcomingIso(48);
      await stubV1(page, slotsOf(true, startsAt), 'closed');
      let taken = false;
      await page.route('**/v1/slots**', (route) =>
        taken && route.request().method() === 'GET'
          ? route.fulfill({ json: slotsOf(false, startsAt) })
          : route.fallback()
      );
      await page.route('**/v1/bookings', (route) => {
        if (route.request().method() !== 'POST') return route.fallback();
        taken = true;
        return route.fulfill({
          status: 409,
          json: { error: { code: 'CONFLICT', message, reason } }
        });
      });
      await reachSubmit(page);
      await page.locator('#confirm-patient-booking').click();
      await expect(page.locator('[data-booking-step="2"]')).toBeVisible();
      await expect(page.locator('#patient-read-status')).toContainText(shown);
      await expect(page.locator('#patient-read-status')).toBeVisible();
      await expect(page.locator(`[data-patient-slot="${SLOT}"]`)).toHaveCount(
        0
      );
    });
  }

  test('a conflict without a slot reason stays on step 3 and asks the patient to call', async ({
    page
  }) => {
    await stubV1(page, slotsOf(true, upcomingIso(48)), 'closed');
    await page.route('**/v1/bookings', (route) =>
      route.request().method() === 'POST'
        ? route.fulfill({ status: 409, json: { error: { code: 'CONFLICT' } } })
        : route.fallback()
    );
    await reachSubmit(page);
    await page.locator('#confirm-patient-booking').click();
    await expect(page.locator('#patient-submit-status')).toContainText(
      '這次無法在網路上完成預約，請來電由櫃台協助。打電話 02-2577-1314'
    );
    await expect(page.locator('[data-booking-step="3"]')).toBeVisible();
  });

  // 320／390／600：電話不斷行、確認句自然、第二次開確認框焦點在「保留預約」。
  for (const [width, height] of [
    [320, 568],
    [390, 664],
    [600, 800]
  ] as const) {
    test(`phone numbers stay on one line and confirmations read naturally at ${width}px`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height });
      await page.route('**/v1/**', (route) => route.abort());
      await page.goto('/booking?internalTestBooking=1');
      const link = page.locator('#patient-status a[href^="tel:"]');
      await expect(link).toBeVisible();
      // 以文字矩形的垂直中心分行：電話連結是 inline-block，getClientRects 永遠只有一個。
      expect(
        await link.evaluate((element) => {
          const range = document.createRange();
          range.selectNodeContents(element);
          const centers = [...range.getClientRects()]
            .map((rect) => (rect.top + rect.bottom) / 2)
            .sort((a, b) => a - b);
          return centers.filter(
            (center, index) => index === 0 || center - centers[index - 1]! > 10
          ).length;
        })
      ).toBe(1);
      await page.unroute('**/v1/**');

      await openOnlineCard(page, { cancel: 'closed' });
      const confirm = page.locator('.confirm-dialog');
      for (const round of [1, 2]) {
        await page.locator('[data-managed-cancel]').click();
        await expect(
          confirm.getByRole('button', { name: '保留預約', exact: true })
        ).toBeFocused();
        if (round === 1) {
          // booking-2：標題說清楚動作，關閉鍵不叫「取消」，免得和「確認取消」混淆。
          await expect(confirm.locator('.confirm-dialog-title')).toHaveText(
            '取消這筆預約？'
          );
          await expect(confirm).toContainText(
            /確定取消 \d+月\d+日（.） \d{2}:\d{2} 的回診？/
          );
          expect(await confirm.innerText()).not.toMatch(/ · |，？/);
          // 窄寬時確認框按鈕上下排列、標籤不拆字。
          const boxes = await confirm.locator('button').evaluateAll((buttons) =>
            buttons.map((button) => {
              const rect = button.getBoundingClientRect();
              return { top: rect.top, height: rect.height };
            })
          );
          for (const box of boxes) expect(box.height).toBeLessThanOrEqual(56);
          if (width <= 480)
            expect(boxes[1]!.top).toBeGreaterThan(boxes[0]!.top);
        }
        await confirm
          .getByRole('button', { name: '保留預約', exact: true })
          .click();
      }

      // booking-2：改期確認框的標題與關閉鍵也寫出動作。
      await pickRescheduleSlot(page, 'slot_alt');
      await expect(confirm.locator('.confirm-dialog-title')).toHaveText(
        '改期這筆預約？'
      );
      await expect(
        confirm.getByRole('button', { name: '不改期', exact: true })
      ).toBeFocused();
      await confirm
        .getByRole('button', { name: '不改期', exact: true })
        .click();
      await expect(confirm).toBeHidden();
    });
  }
});

// DEMO-FOLLOWUP-2026-12-15：諮詢師、名單維護與病人注意標記（只有線上模式有）。
test.describe('consultants and the attention flag online', () => {
  type RosterEntry = {
    consultantId: string;
    displayName: string;
    active: boolean;
  };
  type Row = ContractBooking & {
    consultant?: { consultantId: string; displayName?: string };
    patientFlagged?: true;
    patientFlagReason?: string;
    patient?: { name: string; phone: string };
  };

  /** A stand-in server that keeps its own roster, assignments and flag. */
  async function stubConsultantServer(
    page: Page,
    seed: {
      roster: RosterEntry[];
      rows: Row[];
      assignFailure?: string;
      /** 以前封存的資料還在：「舊資料已刪除」會被拒絕。 */
      oldRecordExists?: boolean;
    }
  ) {
    // 改名、停用會改到物件本身：每條測試用自己的副本，不影響同一個 worker 的下一條。
    const roster = structuredClone(seed.roster);
    const rows = structuredClone(seed.rows);
    const posted: Array<{
      method: string;
      path: string;
      body?: Record<string, unknown>;
    }> = [];
    await stubV1(
      page,
      {
        slots: [
          {
            slotId: 'slot_consultant_open',
            kind: 'initial',
            startsAt: upcomingIso(72),
            available: true
          }
        ]
      },
      {
        appointmentId: 'appointment_consultant_new',
        status: 'confirmed',
        startsAt: upcomingIso(72),
        endsAt: upcomingIso(72.5)
      },
      {},
      { listBookings: () => rows }
    );
    await page.route('**/v1/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      const method = route.request().method();
      const body =
        method === 'GET'
          ? undefined
          : (route.request().postDataJSON() as Record<string, unknown>);
      const assign = /^\/v1\/bookings\/([^/]+)\/consultant$/.exec(path);
      const flag = /^\/v1\/bookings\/([^/]+)\/patient-flag$/.exec(path);
      const entry = /^\/v1\/consultants\/([^/]+)$/.exec(path);
      const card = /^\/v1\/bookings\/([^/]+)\/nhi-card$/.exec(path);
      if (card !== null) {
        posted.push({ method, path, body });
        const row = rows.find((item) => item.appointmentId === card[1])!;
        if (body?.nhiCardMissing === true) row.nhiCardMissing = true;
        else delete row.nhiCardMissing;
        return route.fulfill({
          json: {
            appointmentId: row.appointmentId,
            nhiCardMissing: body?.nhiCardMissing
          }
        });
      }
      if (path === '/v1/consultants' && method === 'GET')
        return route.fulfill({ json: { consultants: roster } });
      if (
        path === '/v1/bookings' &&
        method === 'POST' &&
        body?.consultantId !== undefined
      )
        posted.push({ method, path, body });
      const review = /^\/v1\/bookings\/([^/]+)\/identity-review$/.exec(path);
      if (review !== null) {
        posted.push({ method, path, body });
        const row = rows.find((item) => item.appointmentId === review[1])!;
        if (
          body?.outcome === 'old_record_deleted' &&
          seed.oldRecordExists === true
        )
          return route.fulfill({
            status: 409,
            json: {
              error: {
                code: 'CONFLICT',
                reason: 'IDENTITY_REVIEW_OLD_RECORD_EXISTS',
                message:
                  '還有以前封存的資料沒刪除，不能選「舊資料已刪除」。確定是不同的人，請按「不是同一人」；其他情況請找主管處理。'
              }
            }
          });
        for (const other of rows)
          if (other.patientId === row.patientId)
            delete other.identityReviewRequired;
        return route.fulfill({
          json: { appointmentId: row.appointmentId, outcome: body?.outcome }
        });
      }
      if (
        assign === null &&
        flag === null &&
        entry === null &&
        path !== '/v1/consultants'
      )
        return route.fallback();
      posted.push({ method, path, body });
      if (path === '/v1/consultants') {
        const created = {
          consultantId: `consultant_new_${roster.length}`,
          displayName: String(body?.displayName),
          active: true
        };
        roster.push(created);
        return route.fulfill({ status: 201, json: created });
      }
      if (entry !== null) {
        const target = roster.find((item) => item.consultantId === entry[1])!;
        Object.assign(target, {
          ...(body?.displayName === undefined
            ? {}
            : { displayName: body.displayName }),
          ...(body?.active === undefined ? {} : { active: body.active })
        });
        return route.fulfill({ json: target });
      }
      if (assign !== null) {
        if (seed.assignFailure !== undefined)
          return route.fulfill({
            status: 409,
            json: { error: { code: 'CONFLICT', message: seed.assignFailure } }
          });
        const row = rows.find((item) => item.appointmentId === assign[1])!;
        const id = body?.consultantId as string | null;
        const named = roster.find((item) => item.consultantId === id);
        if (id === null) delete row.consultant;
        else
          row.consultant = {
            consultantId: id,
            displayName: named?.displayName
          };
        return route.fulfill({
          json: { appointmentId: row.appointmentId, consultantId: id }
        });
      }
      const row = rows.find((item) => item.appointmentId === flag![1])!;
      for (const other of rows)
        if (other.patientId === row.patientId) {
          if (body?.flagged === true) {
            other.patientFlagged = true;
            other.patientFlagReason = String(body.reason);
          } else {
            delete other.patientFlagged;
            delete other.patientFlagReason;
          }
        }
      return route.fulfill({
        json: { appointmentId: row.appointmentId, flagged: body?.flagged }
      });
    });
    return { posted, roster, rows };
  }

  const confirmed = (id: string, extra: Partial<Row> = {}): Row => ({
    appointmentId: id,
    status: 'confirmed',
    startsAt: upcomingIso(48),
    endsAt: upcomingIso(48.5),
    bookingKind: 'initial',
    slotId: `slot_${id}`,
    patientId: `patient_${id}`,
    patient: { name: '合成客人甲', phone: '0912000111' },
    ...extra
  });
  const ROSTER: RosterEntry[] = [
    { consultantId: 'consultant_a', displayName: '合成諮詢師甲', active: true },
    { consultantId: 'consultant_b', displayName: '合成諮詢師乙', active: true },
    {
      consultantId: 'consultant_off',
      displayName: '合成諮詢師丙',
      active: false
    }
  ];
  const open = async (page: Page, role: 'admin' | 'front') => {
    await login(page, role, {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await page.evaluate(() => {
      window.location.hash = 'appointments-section';
    });
    await showAllAppointments(page);
  };

  test('the counter assigns a consultant from the list, and a failed save puts the old one back', async ({
    page
  }) => {
    const server = await stubConsultantServer(page, {
      roster: ROSTER,
      rows: [
        confirmed('appointment_c1'),
        confirmed('appointment_c2', {
          consultant: {
            consultantId: 'consultant_off',
            displayName: '合成諮詢師丙'
          }
        }),
        confirmed('appointment_c3', {
          status: 'completed',
          consultant: { consultantId: 'consultant_gone' }
        })
      ]
    });
    await open(page, 'front');

    // 每一列有自己的諮詢師欄（找預約與今天頁都一樣）。
    await expect(page.locator('.appt-list.has-consultant')).toHaveCount(1);
    await expect(
      page.locator('[data-appointment-card] .appt-consultant')
    ).toHaveCount(3);

    const select = page.locator(
      '[data-appointment-card="appointment_c1"] select[data-consultant-select]'
    );
    await expect(select.locator('option')).toHaveText([
      '還沒指派',
      '合成諮詢師甲',
      '合成諮詢師乙'
    ]);
    await select.selectOption('consultant_a');
    await expect(page.locator('#status')).toContainText(
      '的諮詢師已改為合成諮詢師甲。'
    );
    expect(
      server.posted.find((item) => item.path.endsWith('/consultant'))
    ).toMatchObject({
      path: '/v1/bookings/appointment_c1/consultant',
      body: { consultantId: 'consultant_a' }
    });
    await expect(select).toHaveValue('consultant_a');

    // 現任已停用：名字還在、選單沒有把它清掉。
    const inactive = page.locator(
      '[data-appointment-card="appointment_c2"] select'
    );
    await expect(inactive).toHaveValue('consultant_off');
    await expect(inactive.locator('option:checked')).toHaveText('合成諮詢師丙');
    await expect(
      page.locator('[data-appointment-card="appointment_c2"]')
    ).toContainText('這位已停用');
    // 看完診以後只顯示名字；名字讀不到有自己的說法。
    const done = page.locator('[data-appointment-card="appointment_c3"]');
    await expect(done.locator('select')).toHaveCount(0);
    await expect(done.locator('.appt-consultant')).toHaveText(
      '諮詢師已指派，名字讀不到'
    );

    // 櫃台看不到主管的動作與名單維護。
    const first = page.locator('[data-appointment-card="appointment_c1"]');
    await openCard(first);
    await expect(
      first.locator('[data-appointment-action="cancel"]')
    ).toBeVisible();
    await expect(
      first.locator('[data-appointment-action="flag_set"]')
    ).toHaveCount(0);
    await expect(page.locator('#consultant-roster')).toHaveCount(0);
  });

  const pageOverflow = (page: Page) =>
    page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth
    );

  for (const width of [390, 1280] as const) {
    test(`線上模式有諮詢師的清單：每列有諮詢師欄，不撐出橫捲（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await stubConsultantServer(page, {
        roster: ROSTER,
        rows: [
          confirmed('appointment_c1'),
          confirmed('appointment_c2', {
            consultant: {
              consultantId: 'consultant_a',
              displayName: '合成諮詢師甲'
            }
          }),
          confirmed('appointment_c3', {
            status: 'completed',
            consultant: {
              consultantId: 'consultant_a',
              displayName: '合成諮詢師甲'
            }
          })
        ]
      });
      await open(page, 'front');
      const rows = page.locator('[data-appointment-card] .appt-consultant');
      // 手機的找預約列把諮詢師收進卡片；桌機每列都有。
      if (width >= 1280) await expect(rows).toHaveCount(3);
      expect(await pageOverflow(page)).toBeLessThanOrEqual(1);
      await page.goto('/staff?internalTestBooking=1#overview');
      await expect(page.locator('#next-up')).toBeVisible();
      expect(await pageOverflow(page)).toBeLessThanOrEqual(1);
    });
  }

  test('指派後第一下點擊有反應，剛打開的選單不會被背景重畫收掉', async ({
    page
  }) => {
    await stubConsultantServer(page, {
      roster: ROSTER,
      rows: [confirmed('appointment_c1'), confirmed('appointment_c2')]
    });
    await open(page, 'admin');
    const reread = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/v1/consultants' &&
        response.request().method() === 'GET'
    );
    const select = page.locator(
      '[data-appointment-card="appointment_c1"] select[data-consultant-select]'
    );
    await select.focus();
    await select.selectOption('consultant_a');
    await expect(page.locator('#status')).toContainText(
      '的諮詢師已改為合成諮詢師甲。'
    );
    await expect(select).toBeFocused();
    await reread;

    // 背景重讀的資料在等焦點離開；按下時不能先重畫，否則這一下會不見。
    const row = page.locator('[data-appointment-card="appointment_c2"]');
    const openButton = row.locator('button.appt-open');
    await openButton.scrollIntoViewIfNeeded();
    const box = (await openButton.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(120);
    await page.mouse.up();
    await expect(openButton).toHaveAttribute('aria-expanded', 'true');
    await page.waitForTimeout(200);
    await expect(openButton).toHaveAttribute('aria-expanded', 'true');
  });

  test('鍵盤改選後用滑鼠點清單別處：照樣存一次，不會停在沒存的人選', async ({
    page
  }) => {
    const server = await stubConsultantServer(page, {
      roster: ROSTER,
      rows: [confirmed('appointment_c1')]
    });
    await open(page, 'front');
    const card = page.locator('[data-appointment-card="appointment_c1"]');
    const select = card.locator('select[data-consultant-select]');
    await select.focus();
    await page.keyboard.press('ArrowDown');
    await expect(select).toHaveValue('consultant_a');
    await expect(card).toContainText('按 Enter 儲存');
    // 用滑鼠點清單別處（結果摘要）：選單失去焦點，照樣存一次。
    await page.locator('#appointment-result-summary').click();
    await expect(page.locator('#status')).toContainText(
      '的諮詢師已改為合成諮詢師甲。'
    );
    expect(
      server.posted.filter((item) => item.path.endsWith('/consultant'))
    ).toHaveLength(1);
    await expect(card).not.toContainText('按 Enter 儲存');
  });

  test('按 Enter 新增諮詢師：名單立刻看得到，焦點留在名單裡', async ({
    page
  }) => {
    await stubConsultantServer(page, { roster: ROSTER, rows: [] });
    await open(page, 'admin');
    await page.locator('a[href="#accounts-section"]').first().click();
    const panel = page.locator('#consultant-roster');
    const input = panel.locator(
      '[data-consultant-add] input[name="displayName"]'
    );
    await input.fill('合成諮詢師丁');
    await input.press('Enter');
    await expect(panel.locator('[data-consultant-rename]')).toHaveCount(4);
    await expect(
      panel.locator('[data-consultant-rename] input').nth(3)
    ).toHaveValue('合成諮詢師丁');
    await expect(
      panel.locator('[data-consultant-add] button[type="submit"]')
    ).toBeFocused();
  });

  test('a rejected save restores the previous choice and shows the server message', async ({
    page
  }) => {
    await stubConsultantServer(page, {
      roster: ROSTER,
      rows: [confirmed('appointment_c1')],
      assignFailure: '這位諮詢師已停用或不在名單上，請重新選擇。'
    });
    await open(page, 'front');
    const select = page.locator(
      '[data-appointment-card="appointment_c1"] select[data-consultant-select]'
    );
    await select.selectOption('consultant_b');
    await expect(page.locator('#status')).toContainText(
      '這位諮詢師已停用或不在名單上，請重新選擇。'
    );
    await expect(select).toHaveValue('');
    await expect(select).toBeEnabled();
  });

  test('the counter sees the mark on the patient but not the manager actions', async ({
    page
  }) => {
    await stubConsultantServer(page, {
      roster: ROSTER,
      rows: [confirmed('appointment_c1', { patientFlagged: true })]
    });
    await open(page, 'front');
    const row = page.locator('[data-appointment-card="appointment_c1"]');
    await openCard(row);
    const patient = row.locator('.appt-flag');
    await expect(patient).toContainText('注意');
    await expect(patient).toContainText('沒有寫原因');
    await expect(
      row.locator('[data-appointment-action="cancel"]')
    ).toBeVisible();
    await expect(page.locator('[data-patient-flag]')).toHaveCount(0);
  });

  test('the counter adds the no-card mark after the visit, takes it off again, and sees when someone else did', async ({
    page
  }) => {
    const server = await stubConsultantServer(page, {
      roster: ROSTER,
      rows: [confirmed('appointment_c1', { status: 'completed' })]
    });
    await open(page, 'front');
    const card = page.locator('[data-appointment-card="appointment_c1"]');
    const add = card.getByRole('button', { name: '補記未帶卡' });
    const remove = card.getByRole('button', { name: '拿掉未帶卡' });
    const updated = card.locator('[data-card-updated]');
    await openCard(card);
    await expect(remove).toHaveCount(0);
    await add.click();
    await expect(page.locator('#status')).toContainText('本次未帶健保卡');
    await expect(add).toHaveCount(0);
    await expect(updated).toBeHidden();
    await remove.click();
    await expect(page.locator('#status')).toContainText('已拿掉');
    await expect(add).toBeVisible();
    await expect(remove).toHaveCount(0);
    expect(server.posted).toMatchObject([
      { path: '/v1/bookings/appointment_c1/nhi-card' },
      { path: '/v1/bookings/appointment_c1/nhi-card' }
    ]);
    expect(server.posted.map(({ body }) => body?.nhiCardMissing)).toEqual([
      true,
      false
    ]);

    server.rows[0]!.nhiCardMissing = true;
    // The save above starts a refresh of its own. A press during that refresh joins it
    // and can still show the older row, so press again until the change arrives.
    await expect(async () => {
      await page.evaluate(() => {
        (document.activeElement as HTMLElement | null)?.blur();
        document.getElementById('sync-refresh')?.click();
      });
      await expect(updated).toHaveText(
        '這筆預約剛被別人改過，已更新成最新的內容。',
        { timeout: 1_000 }
      );
    }).toPass();
    await expect(remove).toBeVisible();
  });

  test('a manager sets and clears the mark after the confirmation', async ({
    page
  }) => {
    const server = await stubConsultantServer(page, {
      roster: ROSTER,
      rows: [confirmed('appointment_c1')]
    });
    await open(page, 'admin');
    const card = page.locator('[data-appointment-card="appointment_c1"]');
    await openCard(card);
    await card.locator('[data-appointment-action="flag_set"]').click();
    const panel = card.locator('[data-appointment-form="flag"]');
    await expect(panel).toContainText(
      '櫃台會看到提醒；客人看不到，也不影響預約。'
    );
    await panel.getByRole('button', { name: '先不加' }).click();
    await expect(panel).toBeHidden();
    expect(
      server.posted.filter((item) => item.path.endsWith('/patient-flag'))
    ).toHaveLength(0);

    await card.locator('[data-appointment-action="flag_set"]').click();
    // 沒寫原因不能送出；焦點到欄位，說明在面板裡。
    const reason = panel.getByRole('textbox', {
      name: '寫一句原因（40 字以內，不要寫病情、診斷、用藥）'
    });
    await expect(reason).toHaveValue('');
    await panel.getByRole('button', { name: '加上注意' }).click();
    await expect(reason).toBeFocused();
    await expect(panel.locator('[data-card-error]')).toContainText(
      '請寫一句原因（1 到 40 個字）。'
    );
    await reason.fill(' 常改時間，先打電話 ');
    await panel.getByRole('button', { name: '加上注意' }).click();
    // 送出後卡片收起來；再打開就看得到標記與原因。
    await expect(page.locator('#status')).toContainText('已在');
    await openCard(card);
    await expect(card.locator('.appt-flag')).toContainText(
      '常改時間，先打電話'
    );
    expect(
      server.posted.find((item) => item.path.endsWith('/patient-flag'))?.body
    ).toMatchObject({ flagged: true, reason: '常改時間，先打電話' });

    await card.locator('[data-patient-flag="clear"]').click();
    const dialog = page.locator('.confirm-dialog');
    await dialog.getByRole('button', { name: '解除注意標記' }).click();
    await expect(page.locator('#status')).toContainText('解除');
    await openCard(card);
    await expect(card.locator('.appt-flag')).toHaveCount(0);
  });

  for (const width of [320, 1280])
    test(`the counter settles 待櫃台確認 from the card, for every booking of the customer (${width})`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 800 });
      const marked = {
        patientId: 'patient_marked',
        patient: { name: '林雅婷', phone: '0922333444' },
        identityReviewRequired: true
      } as const;
      const server = await stubConsultantServer(page, {
        roster: ROSTER,
        oldRecordExists: true,
        rows: [
          confirmed('appointment_c1', marked),
          confirmed('appointment_c2', { ...marked, startsAt: upcomingIso(50) }),
          confirmed('appointment_c3', { startsAt: upcomingIso(52) })
        ]
      });
      await open(page, 'front');
      const cardOf = (id: string) =>
        page.locator(`[data-appointment-card="${id}"]`);
      await openCard(cardOf('appointment_c3'));
      await expect(
        cardOf('appointment_c3').locator(
          '[data-appointment-action^="identity"]'
        )
      ).toHaveCount(0);

      const card = cardOf('appointment_c1');
      await openCard(card);
      await card.getByRole('button', { name: '舊資料已刪除' }).click();
      const deleted = card.locator(
        '[data-appointment-form="identity_deleted"]'
      );
      await deleted
        .locator('select')
        .selectOption('identity_deleted_by_clinic');
      await deleted.locator('button[type="submit"]').click();
      // 照伺服器說的原因與下一步寫，不是「可能還在，或已經有人處理過」。
      await expect(page.locator('#status')).toContainText(
        '沒有拿掉「待櫃台確認」：還有以前封存的資料沒刪除，不能選「舊資料已刪除」。確定是不同的人，請按「不是同一人」；其他情況請找主管處理。'
      );
      await expect(page.locator('#status')).not.toContainText('可能');
      // 被退回就收起來，畫面才會換成最新的。
      await expect(deleted).toBeHidden();

      await card.getByRole('button', { name: '不是同一人' }).click();
      const panel = card.locator('[data-appointment-form="identity_other"]');
      await expect(panel).toContainText('請找主管處理');
      const submit = panel.locator('button[type="submit"]');
      await submit.click();
      // 沒選原因不能送出。
      await expect(panel.locator('[data-card-error]')).toContainText(
        '請選一個原因。'
      );
      expect(server.posted).toHaveLength(1);
      await panel.locator('select').selectOption('identity_never_visited');
      await submit.click();
      await expect(page.locator('#status')).toContainText(
        '同一位客人的其他預約也一起拿掉了'
      );
      expect(server.posted.at(-1)).toMatchObject({
        path: '/v1/bookings/appointment_c1/identity-review',
        body: {
          outcome: 'not_same_person',
          reasonCode: 'identity_never_visited'
        }
      });
      await expect(page.locator('#appointments')).not.toContainText(
        '待櫃台確認'
      );
    });

  test('the reason panel closes once the flag is gone: settled elsewhere, or after a retry', async ({
    page
  }) => {
    const marked = {
      patientId: 'patient_marked',
      identityReviewRequired: true
    } as const;
    const server = await stubConsultantServer(page, {
      roster: ROSTER,
      rows: [
        confirmed('appointment_c1', marked),
        confirmed('appointment_c2', {
          patientId: 'patient_other',
          identityReviewRequired: true
        })
      ]
    });
    let status = 409;
    await page.route('**/v1/bookings/*/identity-review', (route) => {
      if (status === 200) return route.fallback();
      const error =
        status === 409
          ? { code: 'CONFLICT' }
          : { code: 'SERVICE_UNAVAILABLE', retryable: true };
      return route.fulfill({ status, json: { error } });
    });
    await open(page, 'front');
    const submit = async (id: string) => {
      const card = page.locator(`[data-appointment-card="${id}"]`);
      await openCard(card);
      await card.getByRole('button', { name: '不是同一人' }).click();
      const panel = card.locator('[data-appointment-form="identity_other"]');
      await panel.locator('select').selectOption('identity_never_visited');
      await panel.locator('button[type="submit"]').click();
      return { card, panel };
    };

    // 另一位櫃台先處理好了：不用再按別的，標示和按鈕自己收掉。
    delete server.rows[0]!.identityReviewRequired;
    const first = await submit('appointment_c1');
    await expect(page.locator('#status')).toContainText('可能已經有人處理過');
    await expect(first.panel).toBeHidden();
    await expect(
      first.card.getByRole('button', { name: '不是同一人' })
    ).toHaveCount(0);

    status = 503;
    const second = await submit('appointment_c2');
    // 先等失敗回來，再讓下一次成功：面板送出前就看得到，不能拿它當「已經失敗」。
    const retry = page.locator('#status .inline-retry');
    await expect(retry).toBeVisible();
    await expect(second.panel).toBeVisible();
    status = 200;
    await retry.click();
    await expect(page.locator('#status')).toContainText('已拿掉');
    await expect(second.panel).toBeHidden();
  });

  test('an answer that arrives late leaves the card opened in the meantime alone', async ({
    page
  }) => {
    await stubConsultantServer(page, {
      roster: ROSTER,
      rows: [confirmed('appointment_c1'), confirmed('appointment_c2')]
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/v1/bookings/*/patient-flag', async (route) => {
      await released;
      await route.fallback();
    });
    await open(page, 'admin');
    const first = page.locator('[data-appointment-card="appointment_c1"]');
    const second = page.locator('[data-appointment-card="appointment_c2"]');
    await openCard(first);
    await first.locator('[data-appointment-action="flag_set"]').click();
    const panel = first.locator('[data-appointment-form="flag"]');
    await panel.getByRole('textbox').fill('先打電話');
    await panel.getByRole('button', { name: '加上注意' }).click();
    // 還在等回應就去開另一位：先問，收起第一張。
    await second.locator('[data-appointment-open]').first().click();
    await page
      .locator('.confirm-dialog')
      .getByRole('button', { name: '收起' })
      .click();
    await expect(second).toHaveClass(/is-open/);
    const note = second.locator('input[name="noteText"]');
    await note.fill('下次提醒帶健保卡');
    release();
    await expect(page.locator('#status')).toContainText('已在');
    await expect(second).toHaveClass(/is-open/);
    await expect(note).toHaveValue('下次提醒帶健保卡');
  });

  test('a manager maintains the roster, with a duplicate-name prompt and a plain stop note', async ({
    page
  }) => {
    const server = await stubConsultantServer(page, {
      roster: ROSTER,
      rows: []
    });
    await open(page, 'admin');
    await page.locator('a[href="#accounts-section"]').first().click();
    const panel = page.locator('#consultant-roster');
    await expect(panel).toContainText(
      '停用後不能再被選，已經指派的預約不受影響。'
    );

    // 同名先問，主管可以返回。
    await panel
      .locator('[data-consultant-add] input[name="displayName"]')
      .fill(' 合成諮詢師甲 ');
    await panel.locator('[data-consultant-add] button[type="submit"]').click();
    const dialog = page.locator('.confirm-dialog');
    await expect(dialog).toContainText('已經有同名的諮詢師');
    await dialog.getByRole('button', { name: '返回' }).click();
    expect(server.roster).toHaveLength(3);

    await panel
      .locator('[data-consultant-add] input[name="displayName"]')
      .fill('合成諮詢師丁');
    await panel.locator('[data-consultant-add] button[type="submit"]').click();
    await expect(
      panel.locator('[data-consultant-rename] input').nth(3)
    ).toHaveValue('合成諮詢師丁');
    expect(
      server.posted.find(
        (item) => item.path === '/v1/consultants' && item.method === 'POST'
      )?.body
    ).toMatchObject({
      displayName: '合成諮詢師丁'
    });

    // 改名。
    const rename = panel.locator('[data-consultant-rename="consultant_a"]');
    await rename.locator('input').fill('合成諮詢師戊');
    await rename.locator('button[type="submit"]').click();
    await expect(
      panel.locator('[data-consultant-rename="consultant_a"] input')
    ).toHaveValue('合成諮詢師戊');

    // 停用要先說明，恢復不用。
    await panel.locator('[data-consultant-toggle="consultant_b"]').click();
    await expect(dialog).toContainText(
      '停用後不能再被選，已經指派的預約不受影響。'
    );
    await dialog.getByRole('button', { name: '停用' }).click();
    await expect(
      panel.locator('[data-consultant-toggle="consultant_b"]')
    ).toHaveText('恢復使用');
    await panel.locator('[data-consultant-toggle="consultant_b"]').click();
    await expect(
      panel.locator('[data-consultant-toggle="consultant_b"]')
    ).toHaveText('停用');
  });

  test('the create form offers the consultant only while one is active, and sends the choice', async ({
    page
  }) => {
    const server = await stubConsultantServer(page, {
      roster: ROSTER,
      rows: []
    });
    await login(page, 'front', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await page.evaluate(() => {
      window.location.hash = 'appointments-section';
    });
    await showPanel(page, 'booking-section');
    const field = page.locator('#booking-consultant');
    await expect(field.locator('option')).toHaveText([
      '還沒指派',
      '合成諮詢師甲',
      '合成諮詢師乙'
    ]);
    await expect(page.locator('#booking-consultant-field')).toContainText(
      '諮詢師（可以不選）'
    );
    await page.locator('#booking-name').fill('測試患者甲');
    await page.locator('#booking-phone').fill('0912345678');
    await page.locator('#booking-birth-month').fill('05');
    await page.locator('#booking-birth-day').fill('20');
    await page.locator('#booking-nationality [value="domestic"]').check();
    await page.locator('#booking-notice-channel [value="front_desk"]').check();
    await page.locator('#booking-items [data-booking-item]').first().check();
    await field.selectOption('consultant_b');
    await chooseCalendarSlot(page.locator('#slots'), 'slot_consultant_open');
    await page.locator('#booking-form button[type="submit"]').click();
    await expect(page.locator('#booking-done')).toContainText('測試患者甲');
    expect(
      server.posted.find((item) => item.path === '/v1/bookings')?.body
    ).toMatchObject({
      consultantId: 'consultant_b'
    });
  });

  test('the create form has no consultant field when none is active', async ({
    page
  }) => {
    await stubConsultantServer(page, { roster: [ROSTER[2]!], rows: [] });
    await login(page, 'front', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await showPanel(page, 'booking-section');
    await expect(page.locator('#booking-consultant-field')).toHaveCount(0);
  });

  test('the local synthetic workbench shows none of it', async ({ page }) => {
    await login(page, 'admin', { fresh: true, path: '/staff' });
    await page.evaluate(() => {
      window.location.hash = 'appointments-section';
    });
    await expect(page.locator('#consultant-roster')).toHaveCount(0);
    await expect(page.locator('.appt-consultant')).toHaveCount(0);
    await expect(page.locator('#booking-consultant-field')).toHaveCount(0);
  });
});

// BOOKING-HORIZON-2026-12-17：櫃台沒有預約上限，月曆翻到哪個月就讀哪個月。
test('the counter opens a month far ahead, retries a failed read and keeps it after a refresh', async ({
  page
}) => {
  await page.clock.setFixedTime(new Date('2030-10-15T09:00:00+08:00'));
  const slotIn = (month: string) => ({
    slotId: `slot_${month.replace('-', '')}08_1230`,
    kind: 'initial',
    startsAt: `${month}-08T04:30:00.000Z`,
    endsAt: `${month}-08T05:00:00.000Z`,
    available: true
  });
  const reads: string[] = [];
  let failing = false;
  await stubV1(page, { slots: [] }, 'closed', {}, { listBookings: () => [] });
  await page.route('**/v1/slots**', (route) => {
    const month = new URL(route.request().url()).searchParams.get('month');
    reads.push(month ?? 'near');
    if (month !== null && failing)
      return route.fulfill({
        status: 503,
        json: { error: { code: 'SERVICE_UNAVAILABLE' } }
      });
    // Nothing is bookable this month, so the calendar must still open on it.
    const months = month === null ? ['2030-10', '2030-11'] : [month];
    return route.fulfill({
      json: {
        slots: months.filter((name) => name !== '2030-10').map(slotIn),
        months,
        lastMonth: null
      }
    });
  });
  await login(page, 'front', {
    fresh: true,
    path: '/staff?internalTestBooking=1'
  });
  await page.evaluate(() => {
    window.location.hash = 'appointments-section';
  });
  await showPanel(page, 'booking-section');
  const slots = page.locator('#slots');
  const month = slots.locator('[data-sc-month]');
  await expect(month).toHaveValue('2030-11');
  expect(reads).not.toContain('2030-12');

  // 一個月一個月往後翻，翻到才讀。
  await slots.locator('[data-sc-step="1"]').click();
  await expect(month).toHaveValue('2030-12');
  await expect(
    slots.locator('[data-slot-day="2030-12-08"]:not(.is-empty)')
  ).toBeVisible();

  // 讀不到時說得出是哪個月，按重試就好。
  failing = true;
  await month.selectOption('2031-04');
  await expect(slots).toContainText('4月的時段讀不到，請再試一次。');
  failing = false;
  await slots.getByRole('button', { name: '重試' }).press('Enter');
  await expect(month).toBeFocused();
  await slots.locator('[data-slot-day="2031-04-08"]').click();
  await slots.locator('[data-select-slot="slot_20310408_1230"]').click();
  // 年份寫在月曆的「已選：」；底部的條只寫月日。
  const hint = page.locator('#booking-slot-hint');
  const picked = slots.locator('.sc-picked');
  await expect(picked).toHaveText('已選：2031年4月8日（二）12:30');
  await expect(hint).toContainText(/^4月8日（二）12:30/);

  // 背景更新把翻過的月份一起讀回來：月份、選取與提示都還在。
  reads.length = 0;
  await page.clock.setFixedTime(new Date('2030-10-15T09:01:00+08:00'));
  await page.evaluate(() =>
    document.dispatchEvent(new Event('visibilitychange'))
  );
  await expect.poll(() => reads).toEqual(['near', '2030-12', '2031-04']);
  await expect(month).toHaveValue('2031-04');
  await expect(
    slots.locator('[data-select-slot="slot_20310408_1230"]')
  ).toHaveAttribute('aria-pressed', 'true');
  await expect(picked).toHaveText('已選：2031年4月8日（二）12:30');
  await expect(hint).toContainText(/^4月8日（二）12:30/);
  expect(await month.locator('option').last().textContent()).toBe('2032年4月');

  // 選好之後再往後翻很多個月，更新也不能把選好的時段弄丟。
  for (const next of ['2031-05', '2031-06', '2031-07', '2031-08']) {
    await slots.locator('[data-sc-step="1"]').click();
    await expect(month).toHaveValue(next);
    await expect(
      slots.locator(`[data-slot-day="${next}-08"]:not(.is-empty)`)
    ).toBeVisible();
  }
  reads.length = 0;
  await page.clock.setFixedTime(new Date('2030-10-15T09:02:00+08:00'));
  await page.evaluate(() =>
    document.dispatchEvent(new Event('visibilitychange'))
  );
  await expect
    .poll(() => reads)
    .toEqual(['near', '2031-07', '2031-04', '2031-08']);
  await expect(picked).toHaveText('已選：2031年4月8日（二）12:30');
  await expect(hint).toContainText(/^4月8日（二）12:30/);

  // 從日曆帶入的事件在還沒讀到的月份：讀回來再說能不能約。
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent('beauessence:calendar-booking-suggestion', {
        detail: {
          patientId: 'patient_far',
          candidateId: 'candidate_far',
          patientName: '合成客人甲',
          startsAt: '2032-03-08T04:30:00.000Z'
        }
      })
    )
  );
  // 表單上已經選了時段：帶客人進來前先問，免得無聲清掉填到一半的內容。
  const replace = page.locator('.confirm-dialog');
  await expect(replace).toContainText('打開這一筆會清掉它');
  await replace.getByRole('button', { name: '清掉並打開' }).click();
  await expect(page.locator('#booking-suggestion-label')).toContainText(
    '來自 Google 日曆：合成客人甲 2032年3月8日（一）12:30'
  );
  await expect(month).toHaveValue('2032-03');
  await expect(picked).toHaveText('已選：2032年3月8日（一）12:30');
  await expect(hint).toContainText(/^3月8日（一）12:30/);
});
