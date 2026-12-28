import AxeBuilder from '@axe-core/playwright';
import { initialState } from '../../apps/web/public/modules/state-schema.js';
import { PERMISSIONS } from '../../apps/web/public/modules/constants.js';
import { permissionsFor } from '../../apps/web/public/modules/permissions.js';
import { ROLES } from '../../apps/web/public/vendor/domain/roles.js';
import { totpHelp } from '../../apps/web/src/totp-help.js';
import { expect, test } from './support/test';
import {
  chooseCalendarSlot,
  openCard,
  suppressDailyNotice
} from './support/workbench.js';
import { visit } from './support/followup.js';
import { swapSignIn } from './support/google-sign-in.js';
import {
  CALENDAR_NOTICE_LISTS,
  openCorrection,
  openSteps,
  reviewCard as card
} from './support/calendar-review.js';
import { ownFace, setTheme } from './support/ink.js';
import {
  doubleText,
  hiddenByMenu,
  onlyText,
  settle
} from './support/text-size.js';
import {
  linesOf,
  loosePieces,
  splitWords,
  textLines
} from './support/line-breaks.js';
import {
  paintedContrast,
  paintedContrasts
} from './support/painted-contrast.js';
import { pressOn, watchClicks } from './support/press.js';
import { click, press, type Tap } from './support/tap.js';
import { CLEAR_LOOK, clearLook } from './support/clear-screen.js';

test('TOTP help is keyboard accessible', async ({ page }) => {
  await page.setContent(totpHelp);
  const details = page.locator('details');
  const summary = page.getByText('如何使用手機驗證器？');
  await summary.focus();
  await page.keyboard.press('Enter');
  await expect(details).toHaveAttribute('open', '');
  const links = details.locator('a');
  await expect(links).toHaveCount(4);
  const addresses = [
    'https://apps.apple.com/app/google-authenticator/id388497605',
    'https://play.google.com/store/apps/details?id=com.google.android.apps.authenticator2',
    'https://apps.apple.com/app/microsoft-authenticator/id983156458',
    'https://play.google.com/store/apps/details?id=com.azure.authenticator'
  ];
  for (const [index, address] of addresses.entries()) {
    const link = links.nth(index);
    await expect(link).toHaveAttribute('href', address);
    await expect(link).toHaveAttribute('target', '_blank');
    await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  }
  await expect(details).toContainText('輸入設定金鑰');
  await expect(details).toContainText('依時間');
  await expect(details).toContainText('每 30 秒');
  await summary.focus();
  await page.keyboard.press('Enter');
  await expect(details).not.toHaveAttribute('open', '');
});

const calendarBookingRole = ROLES.map((role) => {
  const accountId = `e2e-role-${role}`;
  const permissions = permissionsFor({
    workspace: {
      authenticated: true,
      currentAccountId: accountId,
      accounts: [{ id: accountId, role, status: 'active' }]
    }
  });
  return { role, permissions };
})
  .filter(({ permissions }) => permissions.includes(PERMISSIONS.CREATE_BOOKING))
  .sort(
    (left, right) => left.permissions.length - right.permissions.length
  )[0]?.role;

if (calendarBookingRole === undefined)
  throw new Error('No role has the canonical create-booking permission.');

// MAINTAINER-ROLE-2026-12-15: the review page never reads the maintainer
// tools, so a stray request from it must fail the test, not be answered.
const MAINTAINER_ONLY_DENIAL = {
  status: 403,
  json: {
    error: { code: 'AUTHORIZATION_DENIED', message: '沒有權限執行這個動作。' }
  }
};

test.describe('CAL-PILOT controlled correction workbench', () => {
  test.beforeEach(async ({ page }) => {
    await suppressDailyNotice(page);
    await page.addInitScript((role) => {
      if (sessionStorage.getItem('calPilotCsrf') === null)
        sessionStorage.setItem('calPilotCsrf', 'csrf_test_token');
      sessionStorage.setItem('calPilotRole', role);
    }, calendarBookingRole);
  });

  test('filters candidates, explains errors in Chinese and sends only closed fields', async ({
    page
  }) => {
    let correction: Record<string, unknown> | undefined;
    await page.route('**/v1/**', async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path === '/v1/calendar-session/me') {
        await route.fulfill({
          json: {
            actorId: 'opaque_server_staff',
            actorRole: calendarBookingRole
          }
        });
        return;
      }
      if (path === '/v1/calendar-session/client-config') {
        await route.fulfill({
          json: {
            apiKey: 'test-api-key',
            authDomain: 'example.invalid',
            projectId: 'test-project',
            appId: 'test-app-id'
          }
        });
        return;
      }
      if (path === '/v1/calendar/status') {
        await route.fulfill({
          json: {
            health: 'healthy',
            activeSource: null,
            lastSuccessfulSyncAt: null,
            nextScheduledSyncAt: null,
            pendingCandidateCount: 1,
            conflictCount: 0,
            expiresAt: '2030-09-30T00:00:00.000Z'
          }
        });
        return;
      }
      if (path === '/v1/calendar/sources') {
        await route.fulfill(MAINTAINER_ONLY_DENIAL);
        return;
      }
      if (path === '/v1/calendar/candidates') {
        await route.fulfill({
          json: [
            {
              candidateId: 'candidate_invalid_001',
              kind: 'invalid_format',
              status: 'pending',
              displayLabel: '格式需修正',
              startsAt: null,
              endsAt: null,
              sourceVersion: 1,
              expectedVersion: 0,
              validationErrors: ['title_format_invalid', 'busy_reason_unknown'],
              createdAt: '2026-08-31T04:00:00.000Z',
              before: null
            }
          ]
        });
        return;
      }
      if (path === '/v1/calendar/availability') {
        await route.fulfill({
          json: {
            generatedAt: '2026-08-31T04:00:00.000Z',
            sourceVersion: 1,
            blocks: []
          }
        });
        return;
      }
      if (path === '/v1/calendar/synthetic-appointments') {
        await route.fulfill(MAINTAINER_ONLY_DENIAL);
        return;
      }
      if (path === '/v1/calendar/synthetic-patients') {
        await route.fulfill({ json: [{ patientCode: 'A17' }] });
        return;
      }
      if (
        path === '/v1/calendar/candidates/candidate_invalid_001/correct' &&
        request.method() === 'POST'
      ) {
        correction = request.postDataJSON() as Record<string, unknown>;
        await route.fulfill({
          json: { candidate: {}, projection: { projectionId: 'opaque_001' } }
        });
        return;
      }
      if (CALENDAR_NOTICE_LISTS.test(path)) {
        await route.fulfill({ json: { items: [], truncated: false } });
        return;
      }
      await route.fulfill({ status: 404, json: {} });
    });

    await page.goto('/staff?calendarPilot=1');
    await expect(
      page.getByRole('heading', { name: '待確認的 Google 日曆變更' })
    ).toBeVisible();
    await expect(
      page.getByText('系統看不懂這個標題。先看 Google 上寫什麼，再選下面一項。')
    ).toBeVisible();
    // One invalid-format candidate: it sits under 「要看一下」, the others are empty.
    await expect(
      page.locator('[data-candidate-filter]').getByRole('button')
    ).toHaveText(['全部 1', '預約 0', '忙碌 0', '要看一下 1']);
    await page.getByRole('button', { name: '預約 0' }).click();
    await expect(page.getByText('這一類目前沒有要確認的。')).toBeVisible();
    await page.getByRole('button', { name: '要看一下 1' }).click();
    const dialog = await openCorrection(page);
    await expect(dialog).toBeVisible();
    // 沒選客人就送出：不會自己約到名單第一位，錯誤指著那一欄。
    const patient = dialog.getByLabel('客人');
    await expect(patient).toHaveValue('');
    await expect(patient.locator('option')).toHaveText([
      '請選客人',
      '測試患者 17'
    ]);
    await dialog.getByRole('button', { name: '建立這筆預約' }).click();
    await expect(dialog.getByRole('alert')).toHaveText('請選客人。');
    await expect(patient).toBeFocused();
    expect(correction).toBeUndefined();
    await patient.selectOption('A17');
    await expect(dialog.locator('input[type="text"]')).toHaveCount(0);
    for (const forbidden of ['name', 'phone', 'editor', 'source', 'anesthesia'])
      await expect(dialog.locator(`[name="${forbidden}"]`)).toHaveCount(0);
    const accessibility = await new AxeBuilder({ page })
      .include('.calendar-pilot-root')
      .withTags(['wcag2a', 'wcag2aa'])
      .analyze();
    expect(
      accessibility.violations.filter((violation) =>
        ['serious', 'critical'].includes(violation.impact ?? '')
      )
    ).toEqual([]);
    // 其他欄位也不預先選好：一次說一欄，焦點跟著過去。
    for (const [name, error, option] of [
      ['bookingKind', '請選初診或回診。', { label: '初診' }],
      ['serviceId', '請選看什麼。', { label: '止鼾' }],
      ['day', '請選日期。', { index: 1 }],
      ['startsAt', '請選時間。', { index: 1 }]
    ] as const) {
      const field = dialog.locator(`[name="${name}"]`);
      await expect(field).toHaveValue('');
      await dialog.getByRole('button', { name: '建立這筆預約' }).click();
      await expect(dialog.getByRole('alert')).toHaveText(error);
      await expect(field).toBeFocused();
      await field.selectOption(option);
    }
    expect(correction).toBeUndefined();
    await dialog.getByRole('button', { name: '建立這筆預約' }).click();
    await expect.poll(() => correction).toBeDefined();
    expect(correction).toMatchObject({
      kind: 'appointment',
      patientCode: 'A17',
      bookingKind: 'initial',
      serviceId: 'service_snoring',
      expectedVersion: 0
    });
    expect(correction).not.toHaveProperty('name');
    expect(correction).not.toHaveProperty('phone');
    expect(correction).not.toHaveProperty('source');
    expect(correction).not.toHaveProperty('anesthesia');
  });

  test('uses a patient suggestion in the existing booking flow and leaves candidate handling manual', async ({
    page
  }) => {
    const startsAt = '2030-09-04T06:00:00.000Z';
    let booking: Record<string, unknown> | undefined;
    let ordinaryBooking: Record<string, unknown> | undefined;
    let bookingCount = 0;
    let handledCandidate: Record<string, unknown> | undefined;
    let candidatePending = true;
    let calendarLogoutAttempted = false;
    let currentSessionCsrf = 'csrf_test_token';
    let freshSessionVerified = false;
    await page.addInitScript(
      (role) => sessionStorage.setItem('calPilotRole', role),
      calendarBookingRole
    );
    await page.route('**/v1/**', async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path === '/v1/calendar-session/me') {
        if (request.headers()['x-csrf-token'] !== currentSessionCsrf) {
          await route.fulfill({
            status: 401,
            json: { error: { code: 'AUTHENTICATION_REQUIRED' } }
          });
          return;
        }
        if (currentSessionCsrf === 'csrf_fresh_test_token')
          freshSessionVerified = true;
        await route.fulfill({
          json: {
            actorId: 'opaque_server_staff',
            actorRole: calendarBookingRole
          }
        });
        return;
      }
      if (path === '/v1/calendar-session/client-config') {
        await route.fulfill({
          json: {
            apiKey: 'test-api-key',
            authDomain: 'example.invalid',
            projectId: 'test-project',
            appId: 'test-app-id'
          }
        });
        return;
      }
      if (path === '/v1/calendar/status') {
        await route.fulfill({
          json: {
            health: 'healthy',
            activeSource: null,
            lastSuccessfulSyncAt: null,
            nextScheduledSyncAt: null,
            pendingCandidateCount: candidatePending ? 1 : 0,
            conflictCount: 0,
            expiresAt: '2030-09-30T00:00:00.000Z'
          }
        });
        return;
      }
      if (path === '/v1/calendar/sources') {
        await route.fulfill(MAINTAINER_ONLY_DENIAL);
        return;
      }
      if (path === '/v1/calendar/candidates') {
        await route.fulfill({
          json: candidatePending
            ? [
                {
                  candidateId: 'candidate_manual_001',
                  kind: 'unmatched',
                  status: 'unmatched',
                  displayLabel: '未對應事件',
                  startsAt,
                  // 60 分鐘：系統不接手，照舊由員工刪掉 Google 那一格。
                  endsAt: '2030-09-04T07:00:00.000Z',
                  sourceVersion: 1,
                  expectedVersion: 0,
                  validationErrors: ['title_format_invalid'],
                  createdAt: '2030-09-01T00:00:00.000Z',
                  appointmentId: null,
                  before: null,
                  suggestedPatientId: 'patient_opaque_001',
                  suggestedPatientName: '合成患者甲',
                  suggestionMethod: 'phone_month_day'
                }
              ]
            : []
        });
        return;
      }
      if (path === '/v1/calendar/availability') {
        await route.fulfill({
          json: {
            generatedAt: '2030-09-01T00:00:00.000Z',
            sourceVersion: 1,
            blocks: []
          }
        });
        return;
      }
      if (path === '/v1/calendar/synthetic-appointments') {
        await route.fulfill(MAINTAINER_ONLY_DENIAL);
        return;
      }
      if (path === '/v1/calendar/synthetic-patients') {
        await route.fulfill({ json: [{ patientCode: 'A17' }] });
        return;
      }
      if (path === '/v1/slots' && request.method() === 'GET') {
        await route.fulfill({
          json: {
            slots: [
              {
                slotId: 'slot_manual_001',
                kind: 'initial',
                startsAt,
                available: true
              }
            ]
          }
        });
        return;
      }
      if (path === '/v1/schedule' && request.method() === 'GET') {
        await route.fulfill({
          json: {
            publishedVersion: 1,
            publishedAt: '2030-01-01T00:00:00.000Z',
            schedule: initialState().schedule
          }
        });
        return;
      }
      if (path === '/v1/bookings' && request.method() === 'GET') {
        await route.fulfill({ json: { appointments: [] } });
        return;
      }
      if (path === '/v1/bookings' && request.method() === 'POST') {
        const body = request.postDataJSON() as Record<string, unknown>;
        if (booking === undefined) booking = body;
        else ordinaryBooking = body;
        bookingCount += 1;
        await route.fulfill({
          status: 201,
          json: {
            appointmentId: `appointment_manual_00${bookingCount}`,
            status: 'confirmed',
            startsAt,
            endsAt: '2030-09-04T06:30:00.000Z'
          }
        });
        return;
      }
      if (path === '/v1/calendar-session' && request.method() === 'DELETE') {
        calendarLogoutAttempted = true;
        await route.fulfill({
          status: 503,
          json: {
            error: { code: 'SERVICE_UNAVAILABLE', message: 'delete failed' }
          }
        });
        return;
      }
      if (path === '/v1/calendar/candidates/candidate_manual_001/reject') {
        handledCandidate = request.postDataJSON() as Record<string, unknown>;
        candidatePending = false;
        await route.fulfill({ json: { candidate: {}, projection: null } });
        return;
      }
      if (CALENDAR_NOTICE_LISTS.test(path)) {
        await route.fulfill({ json: { items: [], truncated: false } });
        return;
      }
      await route.fulfill({ status: 404, json: {} });
    });

    await page.goto('/staff?calendarPilot=1&internalTestBooking=1');
    await expect(page.getByText('建議對應：合成患者甲')).toBeVisible();
    // CAL-UI-2: the suggestion reads before the button, which names the
    // patient; the tab title follows the page and returns on handoff.
    const suggestedText = page.getByText('建議對應：合成患者甲');
    const createBooking = page.getByRole('button', {
      name: '為合成患者甲建立預約'
    });
    expect(
      await suggestedText.evaluate(
        (text, button) =>
          Boolean(
            button &&
            text.compareDocumentPosition(button) &
              Node.DOCUMENT_POSITION_FOLLOWING
          ),
        await createBooking.elementHandle()
      )
    ).toBe(true);
    await expect(page).toHaveTitle('日曆和診所不一樣的｜一森渼診所');
    await createBooking.click();
    await expect(page.locator('#booking-suggestion')).toBeVisible();
    await expect(page).toHaveTitle('預約營運工作臺｜一森渼診所');
    await expect(page.locator('#booking-suggestion-label')).toContainText(
      '合成患者甲'
    );
    const picked = page.locator('#slots .sc-picked');
    await expect(picked).toBeVisible();
    await expect(picked).toHaveText('已選：2030年9月4日（三）14:00');
    await expect(page.locator('#booking-slot-hint')).toContainText(
      /^9月4日（三）14:00/
    );
    await expect(page.locator('#booking-patient')).toBeHidden();
    await page.locator('#booking-items [data-booking-item]').first().check();
    await page.locator('#booking-notice-channel [value="front_desk"]').check();
    await page.locator('#booking-form button[type="submit"]').click();
    await expect
      .poll(() => booking)
      .toMatchObject({
        slotId: 'slot_manual_001',
        onBehalfPatientId: 'patient_opaque_001'
      });
    expect(booking).not.toHaveProperty('patient');
    expect(booking).not.toHaveProperty('phone');
    expect(booking).not.toHaveProperty('birthDate');
    expect(booking).not.toHaveProperty('lookupHash');
    await expect(
      page.getByRole('button', { name: '標記已處理' })
    ).toBeVisible();
    await page.getByRole('button', { name: '標記已處理' }).click();
    // 還沒約好就移除卡片，那位客人會漏掉：先問。
    const handled = page.getByRole('dialog', { name: '標記已處理？' });
    await expect(handled).toContainText('建立預約的話，請先建立');
    // 電腦上確認框蓋住卡片：寫出是哪一筆。
    await expect(handled).toContainText(/這個事件 \d+月\d+日/u);
    expect(handledCandidate).toBeUndefined();
    await handled.getByRole('button', { name: '標記已處理' }).click();
    await expect
      .poll(() => handledCandidate)
      .toMatchObject({
        expectedVersion: 0
      });

    // Re-enter the staff workbench without a page reload, then mimic the
    // Calendar handoff event. An ordinary booking shortcut must discard the
    // transient suggested patient and restore the normal patient fields.
    await page.goto('/staff?internalTestBooking=1');
    await expect(page.locator('.app-shell')).toBeVisible();
    await expect(page.locator('#current-account-label')).not.toBeEmpty();
    await page.evaluate(
      (eventDetail) => {
        window.dispatchEvent(
          new CustomEvent('beauessence:calendar-booking-suggestion', {
            detail: eventDetail
          })
        );
      },
      {
        candidateId: 'candidate_ordinary_001',
        patientId: 'patient_opaque_ordinary_001',
        patientName: '合成患者乙',
        startsAt
      }
    );
    await expect(page.locator('#booking-suggestion')).toBeVisible();
    await expect(page.locator('#booking-section')).toBeVisible();
    const suggestionLabelBeforeOverview = await page
      .locator('#booking-suggestion-label')
      .textContent();
    const patientFieldsBeforeOverview = await page
      .locator('#booking-patient')
      .evaluate((fieldset) => ({
        hidden: (fieldset as HTMLElement).hidden,
        labels: fieldset.textContent,
        controls: Array.from(
          fieldset.querySelectorAll<HTMLInputElement | HTMLSelectElement>(
            'input, select'
          )
        ).map((control) => ({
          id: control.id,
          value: control.value,
          disabled: control.disabled
        }))
      }));
    await page.locator('[data-workspace-nav][href="#overview"]').click();
    await expect(page.locator('#overview')).toBeVisible();
    const suggestion = page.locator('#booking-suggestion');
    await expect(suggestion).toHaveJSProperty('hidden', false);
    await expect(suggestion).not.toHaveAttribute('hidden', '');
    expect(suggestionLabelBeforeOverview).toContain(
      '來自 Google 日曆：合成患者乙 2030年'
    );
    await expect(page.locator('#booking-suggestion-label')).toHaveText(
      suggestionLabelBeforeOverview ?? ''
    );
    await expect
      .poll(() =>
        page.locator('#booking-patient').evaluate((fieldset) => ({
          hidden: (fieldset as HTMLElement).hidden,
          labels: fieldset.textContent,
          controls: Array.from(
            fieldset.querySelectorAll<HTMLInputElement | HTMLSelectElement>(
              'input, select'
            )
          ).map((control) => ({
            id: control.id,
            value: control.value,
            disabled: control.disabled
          }))
        }))
      )
      .toEqual(patientFieldsBeforeOverview);
    const ordinaryBookingShortcut = page
      .locator('[data-booking-shortcut]')
      .first();
    await expect(ordinaryBookingShortcut).toBeVisible();
    await ordinaryBookingShortcut.click();
    await expect(page.locator('#booking-suggestion')).toBeHidden();
    await expect(page.locator('#booking-suggestion-label')).toHaveText('');
    await expect(page.locator('#booking-name')).toHaveValue('');
    await expect(page.locator('#booking-patient')).toBeVisible();

    // A Calendar logout whose server teardown fails still logs out of the
    // local workbench. Local credentials cannot restore server authority;
    // a separately supplied fresh synthetic server session must not retain
    // the prior suggestion's opaque ID.
    await page.evaluate(
      (eventDetail) => {
        window.dispatchEvent(
          new CustomEvent('beauessence:calendar-booking-suggestion', {
            detail: eventDetail
          })
        );
      },
      {
        candidateId: 'candidate_logout_001',
        patientId: 'patient_opaque_logout_001',
        patientName: '合成患者丙',
        startsAt
      }
    );
    await expect(page.locator('#booking-suggestion')).toBeVisible();
    const logoutControl = await page.locator('#logout').elementHandle();
    await page.locator('#logout').click();
    await expect.poll(() => calendarLogoutAttempted).toBe(true);
    // A new session may only be issued after the previous teardown settled.
    await expect
      .poll(() =>
        logoutControl.evaluate(
          (node) => (node as HTMLElement).dataset.busy !== 'true'
        )
      )
      .toBe(true);
    await expect(page.locator('#login-view')).toBeVisible();
    await expect(page.locator('#booking-suggestion')).toBeHidden();
    await expect(page.locator('#booking-suggestion-label')).toHaveText('');
    await expect(page.locator('#booking-name')).toHaveValue('');
    // A new test server session is issued outside the application. The real
    // boot must still verify /me before reopening its workbench.
    currentSessionCsrf = 'csrf_fresh_test_token';
    await page.evaluate((role) => {
      sessionStorage.removeItem('calPilotOut');
      sessionStorage.setItem('calPilotCsrf', 'csrf_fresh_test_token');
      sessionStorage.setItem('calPilotRole', role);
    }, calendarBookingRole);
    await page.evaluate(() => {
      window.location.hash = 'overview';
    });
    await page.reload();
    await expect.poll(() => freshSessionVerified).toBe(true);
    await expect(page.locator('.app-shell')).toBeVisible();
    await expect(page.locator('#login-view')).toBeHidden();
    await expect(page.locator('#booking-suggestion')).toBeHidden();

    await page.locator('[data-booking-shortcut]').first().click();
    await page.locator('#booking-name').fill('一般預約患者');
    await page.locator('#booking-phone').fill('0998765432');
    await page.locator('#booking-birth-month').fill('04');
    await page.locator('#booking-birth-day').fill('09');
    await page.locator('#booking-nationality [value="domestic"]').check();
    await page.locator('#booking-notice-channel [value="front_desk"]').check();
    await page.locator('#booking-items [data-booking-item]').first().check();
    await chooseCalendarSlot(page.locator('#slots'));
    await page.locator('#booking-form button[type="submit"]').click();
    await expect
      .poll(() => ordinaryBooking)
      .toMatchObject({
        slotId: 'slot_manual_001',
        noticeChannel: 'front_desk',
        intake: {
          name: '一般預約患者',
          phone: '0998765432',
          birthDate: '--04-09',
          nationality: 'domestic'
        }
      });
    expect(ordinaryBooking?.['intake']).not.toHaveProperty('privacyConsent');
    expect(ordinaryBooking).not.toHaveProperty('onBehalfPatientId');
  });
});

// CAL-UI-1: review feedback. Synthetic candidates only; every route is mocked.
/** 新增忙碌時段會先問一次；按下確認框右邊那一顆才送出。 */
async function confirmBusy(
  page: import('@playwright/test').Page,
  tap: Tap = click
) {
  await tap(
    page
      .getByRole('dialog', { name: '新增忙碌時段？' })
      .getByRole('button', { name: '新增忙碌時段', exact: true })
  );
}

const REVIEW_BASE = {
  sourceVersion: 1,
  expectedVersion: 0,
  validationErrors: [] as string[],
  createdAt: '2030-09-01T00:00:00.000Z',
  appointmentId: null as string | null
};
const slot = (day: number, hour: number) => ({
  startsAt: `2030-09-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:00:00.000Z`,
  endsAt: `2030-09-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:30:00.000Z`
});
function reviewCandidates() {
  return [
    {
      ...REVIEW_BASE,
      candidateId: 'cand_blk_001',
      kind: 'create_block',
      status: 'pending',
      displayLabel: '忙碌：會議',
      ...slot(4, 1),
      before: null
    },
    {
      ...REVIEW_BASE,
      candidateId: 'cand_upd_002',
      kind: 'update_appointment',
      status: 'pending',
      displayLabel: 'A17 初診 止鼾',
      appointmentId: 'apt_opaque_002',
      changedFields: ['startsAt', 'endsAt'],
      ...slot(9, 2),
      before: {
        kind: 'appointment',
        displayLabel: 'A17 初診 止鼾',
        ...slot(8, 6)
      }
    },
    {
      ...REVIEW_BASE,
      candidateId: 'cand_blk_003',
      kind: 'create_block',
      status: 'pending',
      displayLabel: '忙碌：教育訓練',
      ...slot(10, 3),
      before: null
    },
    {
      ...REVIEW_BASE,
      candidateId: 'cand_blk_004',
      kind: 'create_block',
      status: 'pending',
      displayLabel: '忙碌：休假',
      ...slot(11, 3),
      before: null
    },
    {
      ...REVIEW_BASE,
      candidateId: 'cand_cnf_005',
      kind: 'conflict',
      status: 'conflict',
      displayLabel: 'A19 初診 止鼾',
      ...slot(12, 2),
      before: {
        kind: 'appointment',
        displayLabel: 'A19 初診 止鼾',
        ...slot(12, 5)
      }
    },
    {
      ...REVIEW_BASE,
      candidateId: 'cand_clc_006',
      kind: 'update_appointment',
      status: 'conflict',
      displayLabel: 'A20 回診 止鼾',
      appointmentId: 'apt_opaque_006',
      ...slot(13, 2),
      before: {
        kind: 'appointment',
        displayLabel: 'A20 回診 止鼾',
        ...slot(13, 6)
      }
    },
    {
      ...REVIEW_BASE,
      candidateId: 'cand_unm_007',
      kind: 'unmatched',
      status: 'conflict',
      displayLabel: '未對應事件',
      startsAt: null,
      endsAt: null,
      before: null
    },
    {
      ...REVIEW_BASE,
      candidateId: 'cand_blk_008',
      kind: 'create_block',
      status: 'pending',
      displayLabel: '忙碌：其他',
      ...slot(14, 3),
      before: null
    },
    {
      ...REVIEW_BASE,
      candidateId: 'cand_ccl_010',
      kind: 'cancel_appointment',
      status: 'conflict',
      displayLabel: 'A22 初診 醫美',
      appointmentId: 'apt_opaque_010',
      startsAt: null,
      endsAt: null,
      before: {
        kind: 'appointment',
        displayLabel: 'A22 初診 醫美',
        ...slot(17, 6)
      }
    }
  ];
}

type Decision = { candidateId: string; action: string; body: unknown };
async function mockReview(
  page: import('@playwright/test').Page,
  options: {
    decide?: (
      decision: Decision,
      route: import('@playwright/test').Route
    ) => Promise<boolean>;
    candidatesGet?: (
      count: number,
      route: import('@playwright/test').Route
    ) => Promise<boolean>;
    deleteSession?: (
      count: number,
      route: import('@playwright/test').Route
    ) => Promise<boolean>;
    statusGet?: (
      count: number,
      route: import('@playwright/test').Route
    ) => Promise<boolean>;
    deliveryFailures?: (
      count: number,
      route: import('@playwright/test').Route
    ) => Promise<boolean>;
    /** Answers GET calendar-takeover-notices; what it does not take falls to the default empty list. */
    takeoverNotices?: (
      count: number,
      route: import('@playwright/test').Route
    ) => Promise<boolean>;
    appointments?: unknown[];
    availabilityBlocks?: unknown[];
    /** The signed-in role; the maintainer tools answer 403 to anyone else. */
    role?: string;
  } = {}
) {
  const role = options.role ?? calendarBookingRole;
  const state = {
    candidates: reviewCandidates(),
    decisions: [] as Decision[],
    candidateReads: 0,
    statusReads: 0,
    deletes: 0,
    deliveryReads: 0,
    noticeReads: 0,
    /** Appointment ids of every 知道了 sent. */
    acknowledged: [] as string[],
    appointments: options.appointments ?? [],
    /** Every request to a maintainer-only route (MAINTAINER-ROLE-2026-12-15). */
    maintainerRequests: [] as string[]
  };
  await page.route('**/v1/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/v1/calendar-session/me') {
      await route.fulfill({
        json: { actorId: 'opaque_server_staff', actorRole: role }
      });
      return;
    }
    if (
      path === '/v1/calendar/sources' ||
      path.startsWith('/v1/calendar/synthetic-appointments')
    ) {
      state.maintainerRequests.push(`${request.method()} ${path}`);
      if (role !== 'system_admin') {
        await route.fulfill(MAINTAINER_ONLY_DENIAL);
        return;
      }
    }
    if (path === '/v1/calendar-session/client-config') {
      await route.fulfill({
        json: {
          apiKey: 'test-api-key',
          authDomain: 'example.invalid',
          projectId: 'test-project',
          appId: 'test-app-id'
        }
      });
      return;
    }
    if (path === '/v1/calendar-session' && request.method() === 'DELETE') {
      state.deletes += 1;
      if (await options.deleteSession?.(state.deletes, route)) return;
      await route.fulfill({ json: { signedOut: true } });
      return;
    }
    if (path === '/v1/calendar/status') {
      state.statusReads += 1;
      if (await options.statusGet?.(state.statusReads, route)) return;
      await route.fulfill({
        json: {
          health: 'healthy',
          activeSource: null,
          lastSuccessfulSyncAt: null,
          nextScheduledSyncAt: null,
          pendingCandidateCount: state.candidates.filter(
            ({ status }) => status === 'pending'
          ).length,
          conflictCount: state.candidates.filter(
            ({ status }) => status === 'conflict'
          ).length,
          expiresAt: '2030-09-30T00:00:00.000Z'
        }
      });
      return;
    }
    if (path === '/v1/appointments/calendar-delivery-failures') {
      state.deliveryReads += 1;
      if (await options.deliveryFailures?.(state.deliveryReads, route)) return;
      await route.fulfill({ json: { items: [], truncated: false } });
      return;
    }
    if (path === '/v1/appointments/calendar-takeover-notices') {
      state.noticeReads += 1;
      if (await options.takeoverNotices?.(state.noticeReads, route)) return;
      await route.fulfill({ json: { items: [], truncated: false } });
      return;
    }
    const acknowledge =
      /^\/v1\/appointments\/calendar-takeover-notices\/([^/]+)\/acknowledge$/.exec(
        path
      );
    if (acknowledge !== null && request.method() === 'POST') {
      state.acknowledged.push(acknowledge[1] ?? '');
      await route.fulfill({
        json: { appointmentId: acknowledge[1], acknowledged: true }
      });
      return;
    }
    if (path === '/v1/calendar/sources') {
      await route.fulfill({ json: [] });
      return;
    }
    if (path === '/v1/calendar/candidates' && request.method() === 'GET') {
      state.candidateReads += 1;
      if (await options.candidatesGet?.(state.candidateReads, route)) return;
      await route.fulfill({ json: state.candidates });
      return;
    }
    const decision = /^\/v1\/calendar\/candidates\/([^/]+)\/([a-z]+)$/.exec(
      path
    );
    if (decision !== null && request.method() === 'POST') {
      const record = {
        candidateId: decision[1] ?? '',
        action: decision[2] ?? '',
        body: request.postDataJSON()
      };
      state.decisions.push(record);
      if (await options.decide?.(record, route)) return;
      state.candidates = state.candidates.filter(
        (candidate) => candidate.candidateId !== record.candidateId
      );
      await route.fulfill({ json: { candidate: {}, projection: null } });
      return;
    }
    if (path === '/v1/calendar/availability') {
      await route.fulfill({
        json: {
          generatedAt: '2030-09-01T00:00:00.000Z',
          sourceVersion: 1,
          blocks: options.availabilityBlocks ?? []
        }
      });
      return;
    }
    if (path === '/v1/calendar/synthetic-appointments') {
      await route.fulfill({ json: state.appointments });
      return;
    }
    const cancel =
      /^\/v1\/calendar\/synthetic-appointments\/([^/]+)\/cancel$/.exec(path);
    if (cancel !== null && request.method() === 'POST') {
      state.decisions.push({
        candidateId: cancel[1] ?? '',
        action: 'cancel',
        body: request.postDataJSON()
      });
      await route.fulfill({ json: { appointment: {}, projection: null } });
      return;
    }
    if (path === '/v1/calendar/synthetic-patients') {
      await route.fulfill({ json: [{ patientCode: 'A17' }] });
      return;
    }
    await route.fulfill({ status: 404, json: {} });
  });
  return state;
}

// The app's own scrolls are smooth (modules/scroll-motion.js); measure only
// once the page has stopped moving.
const settledScroll = (page: import('@playwright/test').Page) =>
  page.evaluate(
    () =>
      new Promise<number>((resolve) => {
        let last = -1;
        let still = 0;
        const tick = () => {
          if (window.scrollY === last) still += 1;
          else {
            still = 0;
            last = window.scrollY;
          }
          if (still >= 10) resolve(last);
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      })
  );

const MAINTAINER_URL = '/staff?calendarPilot=1&view=maintainer';

/** A verified maintainer (system_admin) session; runs after the describe's own role init. */
const asMaintainer = (page: import('@playwright/test').Page) =>
  page.addInitScript(() =>
    sessionStorage.setItem('calPilotRole', 'system_admin')
  );

/** 採用 Google 的時間 on the first card, through its confirmation. */
async function useGoogleTime(
  page: import('@playwright/test').Page,
  tap: Tap = click
) {
  const name = '採用 Google 的時間';
  await tap(card(page, '測試患者 17 初診 止鼾').getByRole('button', { name }));
  await tap(
    page
      .getByRole('dialog', { name: `${name}？` })
      .getByRole('button', { name })
  );
}

test.describe('CAL-PILOT review feedback (CAL-UI-1)', () => {
  test.beforeEach(async ({ page }) => {
    await suppressDailyNotice(page);
    await page.addInitScript((role) => {
      if (sessionStorage.getItem('calPilotCsrf') === null)
        sessionStorage.setItem('calPilotCsrf', 'csrf_test_token');
      sessionStorage.setItem('calPilotRole', role);
    }, calendarBookingRole);
  });

  for (const viewport of [
    { width: 390, height: 664 },
    { width: 1280, height: 900 }
  ])
    test(`a decision keeps its place, says what happened and focuses the next card at ${viewport.width}px`, async ({
      page
    }) => {
      await page.setViewportSize(viewport);
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const state = await mockReview(page, {
        decide: async () => {
          await held;
          return false;
        }
      });
      await page.goto('/staff?calendarPilot=1');
      const decided = card(page, '忙碌：教育訓練');
      // By position: the label changes to the pending text while it runs.
      const approve = decided.locator('.cp-actions button').first();
      await expect(approve).toHaveText('新增忙碌時段');
      await approve.scrollIntoViewIfNeeded();
      // Put the decided card near the bottom of the screen, where a thumb is.
      await decided.evaluate((target, height) => {
        const box = target.getBoundingClientRect();
        window.scrollBy(0, box.bottom - height + 24);
      }, viewport.height);
      await approve.focus();
      // Measured after focusing: focus() may scroll the control into view.
      await settledScroll(page);
      // The room the result takes over: the hidden count and the sentence on it.
      const room = await page
        .getByRole('status')
        .evaluate(
          (node) =>
            node.nextElementSibling!.getBoundingClientRect().bottom -
            node.getBoundingClientRect().top
        );
      await page.keyboard.press('Enter');
      await confirmBusy(page);
      await expect(approve).toHaveText('正在送出…');
      await expect(approve).toHaveAttribute('aria-disabled', 'true');
      await expect(decided).toHaveAttribute('aria-busy', 'true');
      await expect(approve).toBeFocused();
      // Pressing again while it runs sends nothing more.
      await page.keyboard.press('Enter');
      await page.keyboard.press('Space');
      release();
      await expect.poll(() => state.decisions.length).toBe(1);
      await expect(decided).toHaveCount(0);
      expect(state.decisions).toHaveLength(1);
      const status = page.getByRole('status');
      const result = '已新增忙碌時段 9月10日（二）11:00–11:30。';
      await expect(status).toHaveText(result);
      // The result stands where the card was; the bar on top waits its turn.
      const place = page.locator('[data-candidates] > .cp-alert');
      await expect(place).toHaveText(result);
      const next = card(page, '忙碌：休假');
      // Its title, not one of its buttons: no choice looks recommended.
      await expect(next.locator('strong')).toBeFocused();
      // The keyboard's next card is brought whole into view.
      const whole = () =>
        next.evaluate((node) => {
          const box = node.getBoundingClientRect();
          return box.top >= 0 && box.bottom <= window.innerHeight;
        });
      await settledScroll(page);
      expect(await whole()).toBe(true);
      // Off the list: the place closes and the bar on top takes over.
      await page.mouse.move(1, 1);
      await expect(place).toHaveCount(0, { timeout: 10_000 });
      await expect(status).toHaveAttribute('data-tone', 'info');
      // A taller result would push the whole list down under the finger (Safari
      // does not scroll to make up for it); a shorter one leaves a blank line.
      const height = await status.evaluate(
        (node) => node.getBoundingClientRect().height
      );
      // Its own frame is 2px.
      expect(Math.abs(height - room)).toBeLessThanOrEqual(2);
      await expect(next.locator('strong')).toBeFocused();
      await settledScroll(page);
      expect(await whole()).toBe(true);
    });

  test('irreversible decisions ask first, name the consequence and offer only what can work', async ({
    page
  }) => {
    const state = await mockReview(page);
    await page.goto('/staff?calendarPilot=1');

    const update = card(page, '測試患者 17 初診 止鼾');
    await expect(
      update.getByRole('button', { name: '採用 Google 的時間' })
    ).toBeVisible();
    const keep = update.getByRole('button', { name: '保留診所的時間' });
    await update.getByRole('button', { name: '採用 Google 的時間' }).click();
    const use = page.getByRole('dialog', { name: '採用 Google 的時間？' });
    // Only the side that changes, and a plain button: nothing is being deleted.
    await expect(use.locator('p')).toHaveText([
      '「測試患者 17 初診 止鼾」',
      '診所 9月8日（日）14:00 → 改成9月9日（一）10:00',
      'Google 日曆 不變',
      '之後要再改，請到工作臺改期。'
    ]);
    await expect(
      use.getByRole('button', { name: '採用 Google 的時間' })
    ).toHaveClass(/cp-button-primary/u);
    await expect(use).toContainText('之後要再改，請到工作臺改期。');
    await use.getByRole('button', { name: '先不要' }).click();
    expect(state.decisions).toEqual([]);
    await keep.click();
    const dialog = page.getByRole('dialog', { name: '保留診所的時間？' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('9月8日');
    await expect(dialog).toContainText('9月9日');
    // The booking stays confirmed, so its time can still be changed later.
    await expect(dialog).toContainText('之後要再改，請到工作臺改期。');
    await expect(dialog).not.toContainText('無法復原');
    await expect(dialog.getByRole('button', { name: '先不要' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(keep).toBeFocused();
    expect(state.decisions).toEqual([]);

    await keep.click();
    await page
      .getByRole('dialog', { name: '保留診所的時間？' })
      .getByRole('button', { name: '保留診所的時間' })
      .click();
    await expect
      .poll(() => state.decisions)
      .toMatchObject([{ candidateId: 'cand_upd_002', action: 'reject' }]);
    // Wait for the reread to land before clicking further down the list.
    await expect(update).toHaveCount(0);

    // A Calendar conflict offers both sides; a clinic appointment that
    // review turned into a conflict can only keep the clinic time.
    const conflict = card(page, '測試患者 19 初診 止鼾');
    // Each choice says which time the booking ends up at.
    await expect(conflict.getByRole('button')).toHaveText([
      '診所 9月12日（四）13:00 保留診所的時間',
      'Google 日曆 9月12日（四）10:00 採用 Google 的時間'
    ]);
    await conflict.getByRole('button', { name: '採用 Google 的時間' }).click();
    await expect(
      page.getByRole('dialog', { name: '採用 Google 的時間？' })
    ).toContainText(
      /診所\s*9月12日（四）\s*13:00 →\s*改成\s*9月12日（四）\s*10:00\s*Google 日曆\s*不變/u
    );
    await page.keyboard.press('Escape');
    await expect(
      card(page, '測試患者 20 回診 止鼾').getByRole('button')
    ).toHaveText(['診所 9月13日（五）14:00 保留診所的時間']);
    // Deleted in Google after the clinic changed it: it says deleted, once,
    // and where a booking is cancelled.
    const gone = card(page, '測試患者 22 初診 醫美');
    await expect(gone).toContainText('在 Google 日曆被刪除了');
    await expect(gone).toContainText('要取消請到工作臺取消');
    await expect(gone).not.toContainText(/兩邊都改過|日曆上寫的是/u);
    // An unmatched event is still dismissable whatever its status says.
    const unmatched = card(page, '未對應事件');
    await expect(unmatched.getByRole('button')).toHaveText(['標記已處理']);
    // The original title may name a patient, so it is not shown; the way to
    // read it is Google Calendar itself.
    const open = unmatched.getByRole('link', { name: '在 Google 日曆打開' });
    await expect(open).toHaveAttribute(
      'href',
      'https://calendar.google.com/calendar/r'
    );
    await expect(open).toHaveAttribute('target', '_blank');
    await expect(open).toHaveAttribute('rel', 'noopener noreferrer');
    // The server keeps no title for it, so the card says where to look.
    await expect(unmatched.locator('.cp-detail')).toHaveText(
      '請打開 Google 日曆，看這一筆寫的是誰，再到工作臺幫客人約。'
    );
    // The one-button conflict says why, and where a change is made.
    await expect(
      card(page, '測試患者 20 回診 止鼾').locator('.cp-detail')
    ).toContainText(
      '以診所的為準，要改時間請到工作臺改期；已到診或已完成的不能改。'
    );
  });

  test('declining an event says what happens on each side, without the server’s placeholder title', async ({
    page
  }) => {
    const state = await mockReview(page);
    state.candidates = [
      {
        ...REVIEW_BASE,
        candidateId: 'cand_inv_012',
        kind: 'invalid_format',
        status: 'pending',
        displayLabel: '格式需修正',
        ...slot(19, 6),
        validationErrors: ['title_format_invalid'],
        before: null
      },
      {
        ...REVIEW_BASE,
        candidateId: 'cand_blk_003',
        kind: 'create_block',
        status: 'pending',
        displayLabel: '忙碌：教育訓練',
        ...slot(10, 3),
        before: null
      }
    ];
    await page.goto('/staff?calendarPilot=1');
    const unread = page.locator('[data-candidate-id="cand_inv_012"]');
    await expect(unread.locator('.cp-detail')).toHaveText(
      '系統看不懂這個標題。先看 Google 上寫什麼，再選下面一項。'
    );
    // 先看標題、再選是什麼；還沒看之前不替人選，三列一樣重。
    await expect(unread.locator('.cp-actions > *')).toHaveText([
      '看 Google 上的標題'
    ]);
    await expect(unread.locator('.cp-button-primary')).toHaveCount(0);
    const steps = await openSteps(page, '都不是', unread);
    // The server only marks it handled: nothing is written on either side.
    await expect(steps.locator('p')).toHaveText([
      /^9月19日（四）\s*14:00/u,
      '不會新增預約或忙碌，Google 日曆那一格會留著。',
      '送出後無法復原。'
    ]);
    await expect(steps).not.toContainText('格式需修正');
    await page.keyboard.press('Escape');
    await card(page, '忙碌：教育訓練')
      .getByRole('button', { name: '不新增忙碌時段' })
      .click();
    await expect(
      page.getByRole('dialog', { name: '不新增忙碌時段？' }).locator('p')
    ).toHaveText([
      '「忙碌：教育訓練」 9月10日（二）11:00–11:30',
      '診所 不會新增忙碌，這段時間照舊開放',
      'Google 日曆 這個事件會留著',
      '送出後無法復原。'
    ]);
  });

  test('each side of a conflict sends its own resolution', async ({ page }) => {
    const state = await mockReview(page, {
      // Refused, so the card stays and the other side can be tried as well.
      decide: async (_decision, route) => {
        await route.fulfill({ status: 503, json: {} });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    const conflict = card(page, '測試患者 19 初診 止鼾');
    for (const [index, [label, resolution]] of (
      [
        ['保留診所的時間', 'system'],
        ['採用 Google 的時間', 'google']
      ] as const
    ).entries()) {
      await conflict.getByRole('button', { name: label }).click();
      await page
        .getByRole('dialog', { name: `${label}？` })
        .getByRole('button', { name: label })
        .click();
      await expect.poll(() => state.decisions.length).toBe(index + 1);
      await expect(conflict.getByRole('alert')).toBeVisible();
      expect(state.decisions.at(-1)).toMatchObject({
        candidateId: 'cand_cnf_005',
        action: 'resolve',
        body: { resolution }
      });
    }
  });

  test('a failed decision stays in its card, in Chinese, and a 409 rereads the list', async ({
    page
  }) => {
    let mode: 'unavailable' | 'offline' | 'conflict' = 'unavailable';
    const state = await mockReview(page, {
      decide: async (decision, route) => {
        if (mode === 'offline') await route.abort('internetdisconnected');
        else if (mode === 'unavailable')
          await route.fulfill({
            status: 503,
            json: {
              error: {
                code: 'SERVICE_UNAVAILABLE',
                message: 'Service Unavailable'
              }
            }
          });
        else {
          // Someone else updated it: the reread shows a newer version.
          state.candidates = state.candidates.map((candidate) =>
            candidate.candidateId === decision.candidateId
              ? { ...candidate, expectedVersion: candidate.expectedVersion + 1 }
              : candidate
          );
          await route.fulfill({
            status: 409,
            json: {
              error: {
                code: 'CONFLICT',
                message: '資料狀態已變更，請重新整理後再試。'
              }
            }
          });
        }
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    const target = card(page, '忙碌：會議');
    const approve = target.getByRole('button', {
      name: '新增忙碌時段',
      exact: true
    });

    await approve.click();
    await confirmBusy(page);
    const alert = target.getByRole('alert');
    // A non-Chinese server message is never shown to staff.
    // One sentence: what is not known, and that pressing again is safe.
    await expect(alert).toHaveText(
      '不確定「新增忙碌時段」有沒有完成。請稍後再按一次，不會做兩次。'
    );
    expect(await loosePieces(page.locator('.cp-alert'))).toEqual([]);
    await expect(approve).toBeFocused();
    await expect(approve).toHaveText('新增忙碌時段');
    // No success message: the status line still shows only the count.
    await expect(page.getByRole('status')).toHaveText('共 9 筆');

    mode = 'offline';
    await approve.click();
    await confirmBusy(page);
    await expect(alert).toContainText(
      '網路斷了，不確定「新增忙碌時段」有沒有完成'
    );
    await expect(target).not.toContainText('Failed to fetch');
    await page.waitForTimeout(5500);
    await expect(alert).toBeVisible();

    mode = 'conflict';
    const reads = state.candidateReads;
    await approve.click();
    await confirmBusy(page);
    await expect.poll(() => state.candidateReads).toBe(reads + 1);
    await expect(card(page, '忙碌：會議').getByRole('alert')).toContainText(
      '清單已重新讀取'
    );
  });

  test('cards and metrics read in Chinese, without raw ids or field names', async ({
    page
  }) => {
    await mockReview(page);
    await page.goto('/staff?calendarPilot=1');
    const update = card(page, '測試患者 17 初診 止鼾');
    // 兩邊的時間已在卡片上，不再另寫「變更 開始時間、結束時間」。
    await expect(update).not.toContainText('開始時間、結束時間');
    await expect(update).not.toContainText('發現');
    await expect(update).not.toContainText('apt_opaque_002');
    await expect(update).not.toContainText(/startsAt|endsAt/);
    const metrics = page.locator('[data-status-grid]');
    await expect(metrics).toContainText('正常');
    await expect(metrics).not.toContainText('healthy');
  });

  test('a clinic deletion conflict keeps the booking with wording about the deleted event', async ({
    page
  }) => {
    await mockReview(page);
    await page.goto('/staff?calendarPilot=1');
    const deleted = card(page, '測試患者 22 初診 醫美');
    await expect(deleted.getByRole('button')).toHaveText([
      '診所 9月17日（二）14:00 保留診所預約'
    ]);
    await deleted.getByRole('button', { name: '保留診所預約' }).click();
    const dialog = page.getByRole('dialog', { name: '保留診所預約？' });
    await expect(dialog).toContainText('重新建立');
    await expect(dialog).not.toContainText('改回');
    await page.keyboard.press('Escape');
  });

  test('clinic appointment cards name the patient and the clinic time, and the copy never repeats 「診所預約」 (F-W12-02)', async ({
    page
  }) => {
    const clinicCancel = (
      candidateId: string,
      name: string | undefined,
      day: number
    ) => ({
      ...REVIEW_BASE,
      candidateId,
      kind: 'cancel_appointment',
      status: 'pending',
      displayLabel: '診所預約',
      appointmentId: `apt_opaque_${candidateId}`,
      ...(name === undefined ? {} : { appointmentPatientName: name }),
      startsAt: null,
      endsAt: null,
      before: { kind: 'appointment', displayLabel: '診所預約', ...slot(day, 2) }
    });
    await mockReview(page, {
      candidatesGet: async (_count, route) => {
        await route.fulfill({
          json: [
            clinicCancel('cand_clinic_01', '合成患者甲', 18),
            clinicCancel('cand_clinic_02', '合成患者乙', 19),
            { ...clinicCancel('cand_clinic_03', undefined, 20), before: null }
          ]
        });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    // Two cancellations are told apart by patient and clinic time.
    const first = card(page, '合成患者甲');
    const second = card(page, '合成患者乙');
    await expect(first.locator('.cp-diff dd').first()).toHaveText(
      '診所 9月18日（三）10:00 保留診所預約'
    );
    await expect(second.locator('.cp-diff dd').first()).toHaveText(
      '診所 9月19日（四）10:00 保留診所預約'
    );
    // Linked but unreadable: never 「診所沒有這筆」.
    const unread = card(page, '這筆預約在 Google 日曆被刪除了');
    await expect(unread.locator('.cp-diff dd').first()).toHaveText(
      '診所 現在讀不到時間 保留診所預約'
    );
    await expect(page.locator('[data-candidates]')).not.toContainText(
      '診所沒有這筆'
    );
    await expect(
      page.locator('[data-candidates] strong', { hasText: '診所預約' })
    ).toHaveCount(0);
    await expect(page.locator('[data-candidates]')).not.toContainText(
      'apt_opaque_'
    );

    await first.getByRole('button', { name: '取消這筆預約' }).click();
    let dialog = page.getByRole('dialog', { name: '取消這筆預約？' });
    await expect(dialog).toContainText(
      '「合成患者甲」的預約會取消，時段會空出來。時間 9月18日（三）10:00'
    );
    await expect(dialog).not.toContainText('「診所預約」');
    await page.keyboard.press('Escape');

    await unread.getByRole('button', { name: '保留診所預約' }).click();
    dialog = page.getByRole('dialog', { name: '保留診所預約？' });
    await expect(dialog).toContainText('這筆預約維持不變');
    await expect(dialog).not.toContainText('「診所預約」');
    await page.keyboard.press('Escape');
  });

  test('Google 上的忙碌還沒加進診所就刪掉：照實說診所沒有這段，只給按得成的按鈕', async ({
    page
  }) => {
    const busy = {
      ...REVIEW_BASE,
      kind: 'release_block',
      status: 'pending',
      displayLabel: '忙碌：會議',
      ...slot(18, 2),
      // 伺服器把上一次的 Google 時間放在這裡；診所沒有採用過。
      before: { kind: 'busy', displayLabel: '忙碌：會議', ...slot(18, 2) }
    };
    const decided: string[] = [];
    await mockReview(page, {
      candidatesGet: async (_count, route) => {
        await route.fulfill({
          json: [
            { ...busy, candidateId: 'cand_never', appointmentId: null },
            {
              ...busy,
              candidateId: 'cand_adopted',
              displayLabel: '忙碌：盤點',
              appointmentId: 'block_opaque_01'
            }
          ]
        });
        return true;
      },
      decide: async (decision, route) => {
        decided.push(`${decision.candidateId} ${decision.action}`);
        await route.fulfill({ json: {} });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    const never = card(page, '忙碌：會議');
    await expect(never).toContainText('診所本來就沒有這段忙碌');
    await expect(never).not.toContainText(/客人約(不)?得到|兩邊相同/);
    // 事件已經刪掉了：寫的是它原本的時間，不像還在日曆上。
    await expect(never.locator('.cp-diff dd')).toHaveText(
      'Google 日曆原本 9月18日（三）10:00–10:30'
    );
    // 「解除忙碌時段」伺服器一定拒絕：不給。
    await expect(never.getByRole('button')).toHaveText(['標記已處理']);
    await never.getByRole('button').click();
    const dialog = page.getByRole('dialog', { name: '標記已處理？' });
    await expect(dialog.locator('p')).toHaveText([
      '「忙碌：會議」 9月18日（三）10:00–10:30\n兩邊都不會變，只是把這筆從清單拿掉。',
      '送出後無法復原。'
    ]);
    // 送出後無法復原的幾個動作同一種樣子，紅色只留給取消客人的預約。
    const go = dialog.getByRole('button', { name: '標記已處理' });
    await expect(go).toHaveClass('cp-button cp-button-primary');
    await go.click();
    await expect.poll(() => decided).toEqual(['cand_never reject']);

    // 診所真的擋著的那一種，照舊兩顆。
    await expect(card(page, '忙碌：盤點').getByRole('button')).toHaveText([
      '保留忙碌時段',
      '解除忙碌時段'
    ]);
  });

  test('讀不到診所的時間：讀得到的那一邊照平常的樣子，兩個選項一樣重、白底細框，確認視窗主要的是「先不要」', async ({
    page
  }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await mockReview(page, {
      candidatesGet: async (_count, route) => {
        await route.fulfill({
          json: [
            {
              ...REVIEW_BASE,
              candidateId: 'cand_unread',
              kind: 'update_appointment',
              status: 'pending',
              displayLabel: '診所預約',
              appointmentPatientName: '合成患者甲',
              appointmentId: 'apt_opaque_unread',
              ...slot(18, 2),
              before: null
            }
          ]
        });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    const target = card(page, '合成患者甲');
    const look = async (name: string) => ({
      face: await target.getByRole('button', { name }).evaluate(ownFace),
      ...(await target.getByRole('button', { name }).evaluate((node) => {
        const action = getComputedStyle(node.lastElementChild ?? node);
        return {
          color: getComputedStyle(node).backgroundColor,
          edge: getComputedStyle(node).borderTop,
          weight: Number(action.fontWeight),
          sizes: [...node.querySelectorAll('*')].map((part) =>
            parseFloat(getComputedStyle(part).fontSize)
          )
        };
      }))
    });
    const keep = await look('保留診所的時間');
    const take = await look('採用 Google 的時間');
    expect({ ...take, sizes: [] }).toEqual({ ...keep, sizes: [] });
    // 先按「重新讀取」：淡彩只給那一顆，兩塊時間留白底細框。按得下去的不像停用：框和
    // 讀得到時間的卡片一樣深、動作一樣是粗體，讀不到的那一邊寫清楚。
    expect(keep).toMatchObject({ face: 'none', color: 'rgb(255, 255, 255)' });
    expect(keep.edge).toMatch(/^[1-9][\d.]*px solid rgb\(/u);
    const tinted = await target
      .getByRole('button', { name: '重新讀取' })
      .evaluate(ownFace);
    expect(tinted).toContain('linear-gradient');
    expect(keep.weight).toBeGreaterThanOrEqual(700);
    expect(Math.max(...take.sizes)).toBeGreaterThan(24);
    await expect(
      target.getByRole('button', { name: '保留診所的時間' })
    ).toContainText('現在讀不到時間');
    const readable = await new AxeBuilder({ page })
      .include('[data-candidates]')
      .withRules(['color-contrast', 'target-size'])
      .analyze();
    expect(readable.violations).toEqual([]);
    for (const [label, clinic, google] of [
      [
        '保留診所的時間',
        '診所 不變',
        'Google 日曆 9月18日（三）10:00 → 改成診所的時間'
      ],
      [
        '採用 Google 的時間',
        '診所 現在讀不到時間 → 改成9月18日（三）10:00',
        'Google 日曆 不變'
      ]
    ] as const) {
      await target.getByRole('button', { name: label }).click();
      const dialog = page.getByRole('dialog', { name: `${label}？` });
      await expect(dialog.locator('.cp-plan')).toHaveText([clinic, google]);
      await expect(dialog).toContainText('可以按「先不要」，再按「重新讀取」');
      await expect(dialog).not.toContainText('取代');
      // 建議先回去讀時間：主要的是「先不要」，照樣做的降一級但仍按得下去。
      await expect(dialog.getByRole('button', { name: '先不要' })).toHaveClass(
        'cp-button cp-button-primary'
      );
      await expect(dialog.getByRole('button', { name: label })).toHaveClass(
        'cp-button'
      );
      await expect(dialog.getByRole('button', { name: label })).toBeEnabled();
      // 日期時間與「Google 日曆」各自在同一行。
      const heights = await dialog
        .locator('#cp-confirm-detail .cp-when')
        .evaluateAll((spans) =>
          spans.map((span) => {
            const range = document.createRange();
            range.selectNodeContents(span);
            return new Set(
              [...range.getClientRects()].map(({ bottom }) =>
                Math.round(bottom)
              )
            ).size;
          })
        );
      expect(heights.length).toBeGreaterThan(1);
      expect(new Set(heights)).toEqual(new Set([1]));
      await page.keyboard.press('Escape');
    }
  });

  test('the review page links back to the workbench, and only its own sign-in says calendar review', async ({
    page
  }) => {
    await mockReview(page);
    await page.goto('/staff?calendarPilot=1');
    await expect(
      page.getByRole('link', { name: '返回工作臺' })
    ).toHaveAttribute('href', '/staff');

    // Signed out: the review entry keeps its title; the workbench says 員工登入.
    await page.route('**/v1/calendar-session/me', (route) =>
      route.fulfill({
        status: 401,
        json: { error: { code: 'AUTHENTICATION_REQUIRED' } }
      })
    );
    await page.goto('/staff?calendarPilot=1');
    await expect(
      page.getByRole('heading', { name: '日曆審核登入' })
    ).toBeVisible({ timeout: 15_000 });
    await page.goto('/staff');
    await expect(page.getByRole('heading', { name: '員工登入' })).toBeVisible({
      timeout: 15_000
    });
    await expect(
      page.getByRole('heading', { name: '日曆審核登入' })
    ).toHaveCount(0);
  });

  test('a candidate the server keeps refusing says to ask a manager, not that someone else handled it', async ({
    page
  }) => {
    const state = await mockReview(page, {
      decide: async (_decision, route) => {
        await route.fulfill({
          status: 409,
          json: {
            error: {
              code: 'CONFLICT',
              message: '資料狀態已變更，請重新整理後再試。'
            }
          }
        });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    const stuck = card(page, '測試患者 20 回診 止鼾');
    await stuck.getByRole('button', { name: '保留診所的時間' }).click();
    await page
      .getByRole('dialog', { name: '保留診所的時間？' })
      .getByRole('button', { name: '保留診所的時間' })
      .click();
    await expect.poll(() => state.decisions.length).toBe(1);
    const alert = card(page, '測試患者 20 回診 止鼾').getByRole('alert');
    await expect(alert).toContainText('通知維護者');
    await expect(alert).not.toContainText('其他人');
  });

  test('a cancelled appointment whose reload fails still says it was cancelled', async ({
    page
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await asMaintainer(page);
    const state = await mockReview(page, {
      role: 'system_admin',
      appointments: [
        {
          appointmentId: 'apt_opaque_020',
          patientCode: 'A17',
          bookingKind: 'initial',
          serviceId: 'service_snoring',
          startsAt: '2030-09-20T02:00:00.000Z',
          endsAt: '2030-09-20T02:30:00.000Z',
          status: 'confirmed',
          version: 1
        }
      ],
      statusGet: async (count, route) => {
        if (count === 1) return false;
        await route.fulfill({
          status: 503,
          json: { error: { code: 'SERVICE_UNAVAILABLE' } }
        });
        return true;
      }
    });
    await page.goto(MAINTAINER_URL);
    const appointment = page
      .locator('[data-appointments] > li')
      .filter({ hasText: '測試患者 17' });
    // F-1201-14: no raw patient code on screen.
    await expect(appointment.locator('strong')).toHaveText(
      '測試患者 17・初診・止鼾'
    );
    await appointment.getByRole('button', { name: '取消預約' }).click();
    await page
      .getByRole('dialog', { name: '取消這筆合成預約？' })
      .getByRole('button', { name: '確認取消預約' })
      .click();
    await expect.poll(() => state.decisions.length).toBe(1);
    await expect(appointment.getByRole('alert')).toContainText('已取消');
    expect(errors).toEqual([]);
  });

  test('a Google deletion says it was deleted, not that the format needs fixing', async ({
    page
  }) => {
    await mockReview(page, {
      candidatesGet: async (_count, route) => {
        await route.fulfill({
          json: [
            {
              ...REVIEW_BASE,
              candidateId: 'cand_del_010',
              kind: 'cancel_appointment',
              status: 'pending',
              displayLabel: 'A21 回診 醫美',
              appointmentId: 'apt_opaque_010',
              startsAt: null,
              endsAt: null,
              before: {
                kind: 'appointment',
                displayLabel: 'A21 回診 醫美',
                ...slot(16, 6)
              }
            }
          ]
        });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    const deleted = card(page, '測試患者 21 回診 醫美');
    await expect(deleted).toContainText('已刪除');
    await expect(deleted).not.toContainText('格式需修正');
  });

  test('after the sync has expired the list is still there, nothing can be decided, and it says whom to ask', async ({
    page
  }) => {
    const state = await mockReview(page, {
      candidatesGet: async (_count, route) => {
        await route.fulfill({
          json: [
            ...reviewCandidates(),
            {
              ...REVIEW_BASE,
              candidateId: 'cand_unm_011',
              kind: 'unmatched',
              status: 'unmatched',
              displayLabel: '未對應事件',
              ...slot(18, 6),
              before: null,
              titlePrefill: { name: '王小明' }
            },
            {
              ...REVIEW_BASE,
              candidateId: 'cand_inv_012',
              kind: 'invalid_format',
              status: 'pending',
              displayLabel: '格式需修正',
              ...slot(19, 6),
              validationErrors: ['title_format_invalid'],
              before: null
            }
          ]
        });
        return true;
      },
      statusGet: async (_count, route) => {
        await route.fulfill({
          json: {
            health: 'expired',
            activeSource: null,
            lastSuccessfulSyncAt: '2030-09-01T00:00:00.000Z',
            nextScheduledSyncAt: null,
            pendingCandidateCount: 11,
            conflictCount: 0,
            expiresAt: '2030-09-01T00:00:00.000Z'
          }
        });
        return true;
      }
    });
    // What the server answers once the date has passed.
    for (const path of ['availability', 'synthetic-patients'])
      await page.route(`**/v1/calendar/${path}`, (route) =>
        route.fulfill({ status: 503, json: {} })
      );
    await page.goto('/staff?calendarPilot=1');
    await expect(page.locator('[data-candidates] > li')).toHaveCount(11);
    await expect(page.locator('.calendar-pilot-root')).toContainText(
      '日曆同步已到期，請找主管。'
    );
    await expect(
      card(page, '測試患者 17 初診 止鼾').getByRole('button')
    ).toHaveCount(2);
    for (const button of await page.locator('[data-candidates] button').all())
      await expect(button).toBeDisabled();
    expect(state.decisions).toEqual([]);
  });

  test('adding or changing busy time asks first, says how to take it back, and sends nothing until then', async ({
    page
  }) => {
    const change = {
      ...REVIEW_BASE,
      candidateId: 'cand_busy_change',
      kind: 'update_block',
      status: 'pending',
      displayLabel: '忙碌：盤點',
      appointmentId: 'block_opaque_01',
      ...slot(18, 3),
      before: { kind: 'busy', displayLabel: '忙碌：盤點', ...slot(18, 2) }
    };
    const state = await mockReview(page, {
      candidatesGet: async (_count, route) => {
        await route.fulfill({ json: [...reviewCandidates(), change] });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    for (const [who, label, effect, undo] of [
      [
        '忙碌：會議',
        '新增忙碌時段',
        '這段時間不給客人約',
        '要拿掉，請刪 Google 日曆那一格。'
      ],
      [
        '忙碌：盤點',
        '採用 Google 的忙碌時間',
        '改成9月18日（三）11:00–11:30',
        '要再改，請改 Google 日曆那一格。'
      ]
    ] as const) {
      // 改時間的那一顆是整個時間塊，名稱前面還有日期。
      const button = card(page, who).getByRole('button', {
        name: new RegExp(`(^|[^不])${label}$`)
      });
      await button.click();
      const dialog = page.getByRole('dialog', { name: `${label}？` });
      await expect(dialog).toContainText(effect);
      await expect(dialog).toContainText(undo);
      await dialog.getByRole('button', { name: '先不要' }).click();
      await expect(dialog).toHaveCount(0);
      await expect(button).toBeFocused();
    }
    expect(state.decisions).toEqual([]);
  });

  for (const [form, option, send, named] of [
    ['the busy sheet', '忙碌', '設成忙碌時段', '設成忙碌時段'],
    ['補上資料', '補上資料', '建立這筆預約', '補上資料']
  ] as const)
    test(`${form}: a refusal for pressing too fast says nothing changed, and is not remembered as unknown`, async ({
      page
    }) => {
      let answer: { status: number; json: object } = {
        status: 429,
        json: { error: { code: 'RATE_LIMITED' } }
      };
      await mockReview(page, {
        candidatesGet: async (_count, route) => {
          await route.fulfill({
            json: [
              {
                ...REVIEW_BASE,
                candidateId: 'cand_inv_012',
                kind: 'invalid_format',
                status: 'pending',
                displayLabel: '格式需修正',
                ...slot(19, 6),
                validationErrors: ['title_format_invalid'],
                before: null
              }
            ]
          });
          return true;
        },
        decide: async (_decision, route) => {
          await route.fulfill(answer);
          return true;
        }
      });
      await page.goto('/staff?calendarPilot=1');
      const dialog =
        option === '忙碌'
          ? await openSteps(page, option)
          : await openCorrection(page);
      if (option === '忙碌')
        await dialog.getByText('會議', { exact: true }).click();
      else {
        await dialog.getByLabel('客人').selectOption({ index: 1 });
        await dialog.locator('[name="bookingKind"]').selectOption('initial');
        await dialog.locator('[name="serviceId"]').selectOption({ index: 1 });
        await dialog.locator('[name="day"]').selectOption({ index: 1 });
        await dialog.locator('[name="startsAt"]').selectOption({ index: 1 });
      }
      const button = dialog.getByRole('button', { name: send });
      const said = dialog.getByRole('alert');
      const slow = `「${named}」沒有完成，資料沒有變。操作太快了，請等一分鐘再按。`;
      await button.click();
      await expect(said).toHaveText(slow);
      await expect(button).toBeEnabled();
      await expect(button).not.toHaveAttribute('aria-disabled', 'true');
      // 接著的 409 是真的有人先處理了，不是「上一次有沒有做到」。
      answer = { status: 409, json: {} };
      const answered = page.waitForResponse('**/correct');
      await button.click();
      await answered;
      const refused = page
        .locator('.calendar-pilot-root')
        .getByRole('alert')
        .filter({ hasNotText: '操作太快了' });
      await expect(refused).toBeVisible();
      await expect(refused).not.toContainText('不確定');
    });

  // W-20261228-paused-says-so：伺服器那一句是給客人看的，會叫櫃台打給自己的診所。
  test('while booking is paused: staff read the staff sentence, and a decision says nothing changed', async ({
    page
  }) => {
    const pausedAnswer = {
      status: 503,
      headers: { 'X-Clinic-Maintenance': 'on' },
      json: {
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message: '目前暫停線上預約，請來電 02-2577-1314。'
        }
      }
    };
    let paused = false;
    const state = await mockReview(page, {
      candidatesGet: async (_count, route) => {
        if (paused) await route.fulfill(pausedAnswer);
        return paused;
      },
      decide: async (_decision, route) => {
        await route.fulfill(pausedAnswer);
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    const review = page.locator('.calendar-pilot-root');
    const meeting = card(page, '忙碌：會議');
    await expect(meeting).toBeVisible();
    paused = true;
    await meeting
      .getByRole('button', { name: '新增忙碌時段', exact: true })
      .click();
    await confirmBusy(page);
    await expect(meeting.getByRole('alert')).toHaveText(
      '「新增忙碌時段」沒有完成，資料沒有變。預約頁暫停中，現在只能看、不能改。'
    );
    expect(state.decisions).toHaveLength(1);
    await page.locator('[data-refresh]').click();
    await expect(review.locator('.cp-head').getByRole('alert')).toHaveText(
      '預約頁暫停中，現在讀不到日曆。'
    );
    await expect(review).not.toContainText('請來電');
    // 暫停時才打開這一頁：整頁說同一句，不叫人等一下或去找主管；恢復後按得回清單。
    await page.reload();
    const whole = review.locator('[data-load-error]');
    await expect(whole).toHaveText('預約頁暫停中，現在讀不到日曆。');
    const again = page.getByRole('button', { name: '重新讀取' });
    await again.click();
    await expect(whole).toHaveText('預約頁暫停中，現在讀不到日曆。');
    paused = false;
    await again.click();
    await expect(meeting).toBeVisible();
  });

  test('補上資料 with an unknown outcome: a refusal of another decision on that card still says so', async ({
    page
  }) => {
    let answer: { status: number; json: object } = { status: 503, json: {} };
    await mockReview(page, {
      candidatesGet: async (_count, route) => {
        await route.fulfill({
          json: [
            {
              ...REVIEW_BASE,
              candidateId: 'cand_inv_012',
              kind: 'invalid_format',
              status: 'pending',
              displayLabel: '格式需修正',
              ...slot(19, 6),
              validationErrors: ['title_format_invalid'],
              before: null
            }
          ]
        });
        return true;
      },
      decide: async (_decision, route) => {
        await route.fulfill(answer);
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    const drawer = await openCorrection(page);
    await drawer.getByLabel('客人').selectOption({ index: 1 });
    await drawer.locator('[name="bookingKind"]').selectOption('initial');
    await drawer.locator('[name="serviceId"]').selectOption({ index: 1 });
    await drawer.locator('[name="day"]').selectOption({ index: 1 });
    await drawer.locator('[name="startsAt"]').selectOption({ index: 1 });
    await drawer.getByRole('button', { name: '建立這筆預約' }).click();
    await expect(drawer.getByRole('alert')).toContainText(
      '不確定「補上資料」有沒有完成'
    );
    await drawer.getByRole('button', { name: '關閉' }).click();
    await expect(drawer).toHaveCount(0);
    answer = { status: 429, json: { error: { code: 'RATE_LIMITED' } } };
    const none = await openSteps(page, '都不是');
    await none.getByRole('button', { name: '不採用這筆事件' }).click();
    await expect(none.getByRole('alert')).toHaveText(
      '不確定「補上資料」有沒有完成。操作太快了，請等一分鐘再按。'
    );
  });

  test('設成忙碌時段 after an unknown outcome: a later refusal never says nothing changed', async ({
    page
  }) => {
    let status = 503;
    await mockReview(page, {
      candidatesGet: async (_count, route) => {
        await route.fulfill({
          json: [
            {
              ...REVIEW_BASE,
              candidateId: 'cand_inv_012',
              kind: 'invalid_format',
              status: 'pending',
              displayLabel: '格式需修正',
              ...slot(19, 6),
              validationErrors: ['title_format_invalid'],
              before: null
            }
          ]
        });
        return true;
      },
      decide: async (_decision, route) => {
        await route.fulfill({ status, json: {} });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    const dialog = await openSteps(page, '忙碌');
    await dialog.getByText('會議', { exact: true }).click();
    const send = dialog.getByRole('button', { name: '設成忙碌時段' });
    const said = dialog.locator('[data-inline-error]');
    const refused = async () => {
      const answered = page.waitForResponse('**/correct');
      await send.click();
      await answered;
      await expect(send).toBeEnabled();
      await expect(said).toContainText('不確定「設成忙碌時段」有沒有完成');
    };
    await refused();
    status = 409;
    await refused();
    // 關掉再打開也還記得前一次結果不明。
    await dialog.getByRole('button', { name: '關閉' }).click();
    await openSteps(page, '忙碌');
    await dialog.getByText('會議', { exact: true }).click();
    await refused();
    await expect(said).not.toContainText('資料沒有變');
  });

  // 沒有客人名單，或讀不到已約時段：三列選項照舊，客人預約走工作臺，不出現「補上資料」。
  for (const [missing, path, json] of [
    ['test customers', 'synthetic-patients', undefined],
    ['any test customer on the list', 'synthetic-patients', []],
    ['the booked times', 'availability', undefined]
  ] as const)
    test(`without ${missing} the card asks the same question and never offers 補上資料`, async ({
      page
    }) => {
      let correction: Record<string, unknown> | undefined;
      await mockReview(page, {
        candidatesGet: async (_count, route) => {
          await route.fulfill({
            json: [
              {
                ...REVIEW_BASE,
                candidateId: 'cand_inv_012',
                kind: 'invalid_format',
                status: 'pending',
                displayLabel: '格式需修正',
                ...slot(19, 6),
                validationErrors: ['title_format_invalid'],
                before: null
              }
            ]
          });
          return true;
        },
        decide: async (decision, route) => {
          correction = decision.body as Record<string, unknown>;
          await route.fulfill({ json: { candidate: {}, projection: null } });
          return true;
        }
      });
      await page.route(`**/v1/calendar/${path}`, (route) =>
        route.fulfill(json === undefined ? { status: 503, json: {} } : { json })
      );
      await page.goto('/staff?calendarPilot=1');
      const item = card(page, '格式需修正');
      await expect(item.locator('.cp-detail')).toHaveText(
        '系統看不懂這個標題。先看 Google 上寫什麼，再選下面一項。'
      );
      // 手機由上到下：發生什麼、為什麼、幾月幾日幾點、看標題、這是什麼。電腦上時間與看標題
      // 的按鈕在標題旁邊，三列選項還是在它們下面。
      for (const width of [390, 1280]) {
        await page.setViewportSize({ width, height: 844 });
        const parts =
          width === 390
            ? [
                '.cp-headline',
                '.cp-detail',
                '.cp-diff dd',
                '.cp-actions',
                '.cp-ask h3',
                '.cp-ask button'
              ]
            : ['.cp-diff dd', '.cp-ask h3', '.cp-ask button'];
        await expect
          .poll(
            () =>
              item.evaluate((node, names) => {
                const top = (part: string) =>
                  node.querySelector(part)!.getBoundingClientRect().top;
                return [...names].sort((one, other) => top(one) - top(other));
              }, parts),
            { message: `${width}` }
          )
          .toEqual(parts);
      }
      await page.setViewportSize({ width: 375, height: 812 });
      const guest = await openSteps(page, '客人預約', item);
      await expect(
        guest.getByRole('button', { name: '去建立預約' })
      ).toBeVisible();
      await expect(guest.getByRole('button', { name: '補上資料' })).toHaveCount(
        0
      );
      // 手機要折行時不把詞拆開。
      expect(
        await linesOf(page, '.cp-steps [data-now] > p', '補上客人資料')
      ).toBe(1);
      await page.keyboard.press('Escape');
      const dialog = await openSteps(page, '忙碌', item);
      await expect(dialog.getByRole('heading', { name: '忙碌' })).toBeFocused();
      await expect(dialog.locator('[name="patientCode"]')).toHaveCount(0);
      await dialog.getByText('教育訓練', { exact: true }).click();
      await dialog.getByRole('button', { name: '設成忙碌時段' }).click();
      await expect
        .poll(() => correction)
        .toMatchObject({
          kind: 'busy',
          busyReason: 'training',
          timeRange: { kind: 'timed', startsAt: '2030-09-19T06:00:00.000Z' }
        });
    });

  // 原本預設「會議」：沒看就送出，原因會寫錯。
  test('the busy reason starts unchosen, and the message sits by that field', async ({
    page
  }) => {
    const state = await mockReview(page, {
      candidatesGet: async (_count, route) => {
        await route.fulfill({
          json: [
            {
              ...REVIEW_BASE,
              candidateId: 'cand_inv_012',
              kind: 'invalid_format',
              status: 'pending',
              displayLabel: '格式需修正',
              ...slot(19, 6),
              validationErrors: ['title_format_invalid'],
              before: null
            }
          ]
        });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    const dialog = await openSteps(page, '忙碌');
    // 四個原因是一組選項：紅字寫在整組正下方，四格都換成紅框。
    const reasons = dialog.getByRole('group', { name: '為什麼不能約？' });
    const reason = reasons.getByRole('radio').first();
    await expect(reasons.getByRole('radio')).toHaveCount(4);
    await expect(reasons.getByRole('radio', { checked: true })).toHaveCount(0);
    await dialog.getByRole('button', { name: '設成忙碌時段' }).click();
    const alert = dialog.getByRole('alert');
    await expect(alert).toHaveText('請選原因。');
    await expect(reason).toBeFocused();
    await expect(reason).toHaveAttribute('aria-invalid', 'true');
    expect(state.decisions).toEqual([]);
    const field = (await reasons.locator('label').last().boundingBox())!;
    const message = (await alert.boundingBox())!;
    const gap = message.y - (field.y + field.height);
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThanOrEqual(8);
    const first = (await reasons.locator('label').first().boundingBox())!;
    expect(Math.abs(message.x - first.x)).toBeLessThanOrEqual(1);
    const paint = (node: Element) => {
      const { borderTopColor, borderTopStyle, color, backgroundColor } =
        getComputedStyle(node);
      return { borderTopColor, borderTopStyle, color, backgroundColor };
    };
    const red = (await alert.evaluate(paint)).color;
    for (const option of await reasons.locator('label').all())
      expect((await option.evaluate(paint)).borderTopColor).toBe(red);
    expect(await alert.evaluate(paint)).toMatchObject({
      borderTopStyle: 'none',
      backgroundColor: 'rgba(0, 0, 0, 0)'
    });
  });

  test('the message for a right-hand field sits under that field too', async ({
    page
  }) => {
    const state = await mockReview(page, {
      candidatesGet: async (_count, route) => {
        await route.fulfill({
          json: [
            {
              ...REVIEW_BASE,
              candidateId: 'cand_inv_012',
              kind: 'invalid_format',
              status: 'pending',
              displayLabel: '格式需修正',
              ...slot(19, 6),
              validationErrors: ['title_format_invalid'],
              before: null
            }
          ]
        });
        return true;
      }
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/staff?calendarPilot=1');
    const dialog = await openCorrection(page);
    await dialog.getByLabel('客人').selectOption({ index: 1 });
    await dialog.locator('[name="bookingKind"]').selectOption('initial');
    await dialog.getByRole('button', { name: '建立這筆預約' }).click();
    const alert = dialog.getByRole('alert');
    await expect(alert).toHaveText('請選看什麼。');
    const field = (await dialog.getByLabel('看什麼').boundingBox())!;
    const message = (await alert.boundingBox())!;
    expect(Math.abs(message.x - field.x)).toBeLessThanOrEqual(1);
    expect(message.y).toBeGreaterThanOrEqual(field.y + field.height);
    expect(state.decisions).toEqual([]);
  });

  // 瀏覽器自己的時間欄寫「下午 02:00」，卡片上寫 14:00。
  test('the busy form writes times on a 24-hour clock, starts from the event’s own time and sends what was chosen', async ({
    page
  }) => {
    let correction: Record<string, unknown> | undefined;
    await mockReview(page, {
      candidatesGet: async (_count, route) => {
        await route.fulfill({
          json: [
            {
              ...REVIEW_BASE,
              candidateId: 'cand_inv_012',
              kind: 'invalid_format',
              status: 'pending',
              displayLabel: '格式需修正',
              // 台北 14:10–23:30：不在刻度上的時間也要留著。
              startsAt: '2030-09-19T06:10:00.000Z',
              endsAt: '2030-09-19T15:30:00.000Z',
              validationErrors: ['busy_reason_unknown'],
              before: null
            }
          ]
        });
        return true;
      },
      decide: async (decision, route) => {
        correction = decision.body as Record<string, unknown>;
        await route.fulfill({ json: { candidate: {}, projection: null } });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    const dialog = await openSteps(page, '忙碌');
    await dialog.getByRole('button', { name: '改時間' }).click();
    await expect(dialog.locator('[type="datetime-local"]')).toHaveCount(0);
    await expect(dialog.locator('[type="time"]')).toHaveCount(0);
    await expect(dialog).not.toContainText('（台北）');
    await expect(dialog.getByLabel('時間類型').locator('option')).toHaveText([
      '幾點到幾點',
      '整天／跨日'
    ]);
    const start = dialog.getByLabel('開始時間');
    const end = dialog.getByLabel('結束時間');
    await expect(start).toHaveValue('14:10');
    await expect(end).toHaveValue('23:30');
    await expect(start.locator('option').first()).toHaveText('00:00');
    await expect(start.locator('option').last()).toHaveText('23:45');
    await expect(start.getByText(/[上下]午/)).toHaveCount(0);
    await dialog.getByText('會議', { exact: true }).click();
    // 跨過午夜：結束改到隔天凌晨。
    await dialog.getByLabel('結束日期').first().fill('2030-09-20');
    await end.selectOption('00:15');
    await dialog.getByRole('button', { name: '設成忙碌時段' }).click();
    await expect
      .poll(() => correction)
      .toMatchObject({
        kind: 'busy',
        busyReason: 'meeting',
        timeRange: {
          kind: 'timed',
          startsAt: '2030-09-19T06:10:00.000Z',
          endsAt: '2030-09-19T16:15:00.000Z'
        }
      });
  });

  test('a decision that fails after the list was drawn again says so on the card staff now see', async ({
    page
  }) => {
    let fail: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      fail = resolve;
    });
    const state = await mockReview(page, {
      decide: async (decision, route) => {
        if (decision.candidateId !== 'cand_blk_003') return false;
        await held;
        await route.fulfill({ status: 503, json: {} });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    const training = card(page, '忙碌：教育訓練');
    await training
      .getByRole('button', { name: '新增忙碌時段', exact: true })
      .click();
    await confirmBusy(page);
    await expect.poll(() => state.decisions.length).toBe(1);
    await card(page, '忙碌：會議')
      .getByRole('button', { name: '新增忙碌時段', exact: true })
      .click();
    await confirmBusy(page);
    // The other decision redraws the whole list.
    await expect(card(page, '忙碌：會議')).toHaveCount(0);
    await expect(training).not.toHaveAttribute('aria-busy');
    fail();
    await expect(training.getByRole('alert')).toBeVisible();
    // It stays there when another decision redraws the list once more.
    await card(page, '忙碌：休假')
      .getByRole('button', { name: '新增忙碌時段', exact: true })
      .click();
    await confirmBusy(page);
    await expect(card(page, '忙碌：休假')).toHaveCount(0);
    await expect(training.getByRole('alert')).toBeVisible();
  });

  test('a decision that did not go through never looks like a success, and says what happened to the data', async ({
    page
  }) => {
    await page.clock.install();
    let answer = { status: 422, json: {} as unknown };
    const state = await mockReview(page, {
      decide: async (_decision, route) => {
        await route.fulfill(answer);
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    const first = card(page, '忙碌：會議');
    const add = first.getByRole('button', {
      name: '新增忙碌時段',
      exact: true
    });
    await add.click();
    await confirmBusy(page);
    await expect(first.getByRole('alert')).toHaveText(
      '「新增忙碌時段」沒有完成，資料沒有變。目前無法完成操作，請稍後再試。'
    );
    // 第一次用真的滑鼠；之後每一次按的都是同一顆，要看的是伺服器回答以後寫什麼。
    // 伺服器自己擋下來的 429：還沒開始做，不說「不確定」，按鈕馬上可以再按。
    answer = { status: 429, json: { error: { code: 'RATE_LIMITED' } } };
    await press(add);
    await confirmBusy(page, press);
    await expect(first.getByRole('alert')).toHaveText(
      '「新增忙碌時段」沒有完成，資料沒有變。操作太快了，請等一分鐘再按。'
    );
    await expect(add).toBeEnabled();
    await expect(add).not.toHaveAttribute('aria-disabled', 'true');
    // 沒有那個代碼的 429 可能是中間的代理，結果不明。
    answer = { status: 429, json: {} };
    await press(add);
    await confirmBusy(page, press);
    await expect(first.getByRole('alert')).toContainText(
      '不確定「新增忙碌時段」有沒有完成。'
    );
    answer = { status: 503, json: {} };
    await press(add);
    await confirmBusy(page, press);
    await expect(first.getByRole('alert')).toContainText(
      '不確定「新增忙碌時段」有沒有完成。'
    );
    await expect(first.getByRole('alert')).toContainText('不會做兩次');
    // 前一次還不知道做了沒有：這一次被擋下，也不能說資料沒有變。
    answer = { status: 429, json: { error: { code: 'RATE_LIMITED' } } };
    await press(add);
    await confirmBusy(page, press);
    await expect(first.getByRole('alert')).toHaveText(
      '不確定「新增忙碌時段」有沒有完成。操作太快了，請等一分鐘再按。'
    );
    // The clinic changed the booking meanwhile: the card is gone, nothing done.
    answer = {
      status: 200,
      json: { candidate: { status: 'superseded' }, projection: null }
    };
    state.candidates = state.candidates.filter(
      ({ candidateId }) => candidateId !== 'cand_upd_002'
    );
    await useGoogleTime(page, press);
    await expect(page.getByRole('status')).toContainText('不會寫入');
    // 先寫在原位，四秒後收起，同一句話才留在上面那一條：時間由測試往前撥。
    await page.mouse.move(1, 1);
    await page.clock.runFor(8_000);
    await expect(page.getByRole('status')).toHaveAttribute(
      'data-tone',
      'error'
    );
  });

  test('closing 忙碌 while it is sending: a failure shows on the card', async ({
    page
  }) => {
    let fail: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      fail = resolve;
    });
    const state = await mockReview(page, {
      candidatesGet: async (_count, route) => {
        await route.fulfill({
          json: [
            {
              ...REVIEW_BASE,
              candidateId: 'cand_inv_012',
              kind: 'invalid_format',
              status: 'pending',
              displayLabel: '格式需修正',
              ...slot(19, 6),
              validationErrors: ['title_format_invalid'],
              before: null
            }
          ]
        });
        return true;
      },
      decide: async (_decision, route) => {
        await held;
        await route.fulfill({ status: 503, json: {} });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    const invalid = card(page, '格式需修正');
    const dialog = await openSteps(page, '忙碌', invalid);
    await dialog.getByText('會議', { exact: true }).click();
    await dialog.getByRole('button', { name: '設成忙碌時段' }).click();
    await expect.poll(() => state.decisions.length).toBe(1);
    await dialog.getByRole('button', { name: '關閉' }).click();
    await expect(dialog).toHaveCount(0);
    fail();
    // 503：伺服器可能已經寫入，不能說沒有完成。
    await expect(invalid.getByRole('alert')).toContainText(
      '不確定「設成忙碌時段」有沒有完成'
    );
  });

  test('a time that has passed is not offered as a new booking', async ({
    page
  }) => {
    await page.clock.setFixedTime(new Date('2030-09-18T07:00:00.000Z'));
    const event = {
      ...REVIEW_BASE,
      kind: 'unmatched',
      status: 'unmatched',
      displayLabel: '未對應事件',
      ...slot(18, 6),
      before: null
    };
    await mockReview(page, {
      candidatesGet: async (_count, route) => {
        await route.fulfill({
          json: [
            { ...event, candidateId: 'cand_unm_020' },
            {
              ...event,
              candidateId: 'cand_unm_021',
              suggestedPatientId: 'patient_opaque_001',
              suggestedPatientName: '合成患者甲'
            },
            {
              ...event,
              candidateId: 'cand_unm_022',
              displayLabel: 'Google 上已刪除的事件',
              startsAt: null,
              endsAt: null
            }
          ]
        });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    const past = page.locator('[data-candidate-id="cand_unm_020"]');
    await expect(past).toContainText('這個時間已經過了');
    await expect(past.locator('.cp-actions > *')).toHaveText([
      '在 Google 日曆打開',
      '標記已處理'
    ]);
    await expect(
      past.getByRole('link', { name: '在 Google 日曆打開' })
    ).toHaveAttribute(
      'href',
      'https://calendar.google.com/calendar/r/day/2030/9/18'
    );
    const suggested = page.locator('[data-candidate-id="cand_unm_021"]');
    await expect(suggested).toContainText('日曆上多了一筆預約');
    await expect(suggested).toContainText('這個時間已經過了');
    await expect(
      suggested.getByRole('button', { name: '為合成患者甲建立預約' })
    ).toBeDisabled();
    // Already deleted in Google: nobody is told to go and change it there.
    const gone = page.locator('[data-candidate-id="cand_unm_022"]');
    await expect(gone).toContainText('日曆上有一筆被刪掉了');
    await expect(gone.locator('.cp-actions > *')).toHaveText(['標記已處理']);
    await gone.getByRole('button', { name: '標記已處理' }).click();
    await expect(
      page.getByRole('dialog', { name: '標記已處理？' })
    ).toContainText('兩邊都不會變，只是把這筆從清單拿掉。');
  });

  for (const [stage, said] of [
    ['preflight', '沒有切換，仍使用原本的日曆。'],
    ['activate', '不確定有沒有換成功']
  ] as const)
    test(`a calendar switch that fails at ${stage} says which calendar is in use`, async ({
      page
    }) => {
      await asMaintainer(page);
      await mockReview(page, { role: 'system_admin' });
      await page.route('**/v1/calendar/sources', (route) =>
        route.fulfill({
          json: [
            {
              sourceId: 'source_backup',
              displayName: '備用日曆',
              active: false,
              previous: false,
              version: 1,
              preflight: null
            }
          ]
        })
      );
      await page.route('**/v1/calendar/sources/**', async (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path.endsWith(stage))
          await route.fulfill({ status: 503, json: {} });
        else if (path.endsWith('/preflight'))
          await route.fulfill({ json: { preflightId: 'preflight_one' } });
        else
          await route.fulfill({
            json: { preflightId: 'preflight_one', status: 'passed' }
          });
      });
      await page.goto('/staff?calendarPilot=1&view=maintainer');
      const change = page.getByRole('button', { name: '驗證並切換' });
      await change.click();
      await expect(page.getByRole('status')).toContainText(said);
      await expect(page.getByRole('status')).toHaveAttribute(
        'data-tone',
        'error'
      );
      await expect(change).toBeEnabled();
      await expect(change).toBeFocused();
    });

  test('an approval the server turned into a conflict says so on the card', async ({
    page
  }) => {
    const state = await mockReview(page, {
      decide: async (decision, route) => {
        state.candidates = state.candidates.map((candidate) =>
          candidate.candidateId === decision.candidateId
            ? { ...candidate, status: 'conflict', expectedVersion: 1 }
            : candidate
        );
        await route.fulfill({
          json: {
            candidate: {
              candidateId: decision.candidateId,
              status: 'conflict'
            },
            projection: null
          }
        });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    await useGoogleTime(page);
    const updated = card(page, '測試患者 17 初診 止鼾');
    await expect(updated.getByRole('alert')).toContainText(
      '已改列為「兩邊都改過」'
    );
    await expect(updated.getByRole('button')).toHaveText([
      '診所 9月8日（日）14:00 保留診所的時間'
    ]);
    await expect(updated.locator('strong')).toBeFocused();
    // The outcome is on the card, not reported as a success in the status line.
    await expect(page.getByRole('status')).not.toHaveAttribute('data-tone');
  });

  test('a refused approval names the reason the server gave (F-W12-35-b)', async ({
    page
  }) => {
    const state = await mockReview(page, {
      decide: async (decision, route) => {
        state.candidates = state.candidates.map((candidate) =>
          candidate.candidateId === decision.candidateId
            ? { ...candidate, status: 'conflict', expectedVersion: 1 }
            : candidate
        );
        await route.fulfill({
          json: {
            candidate: {
              candidateId: decision.candidateId,
              status: 'conflict'
            },
            projection: null,
            refusalReason: 'slot_closed'
          }
        });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    await useGoogleTime(page);
    const alert = card(page, '測試患者 17 初診 止鼾').getByRole('alert');
    await expect(alert).toContainText('沒有開放預約');
    await expect(alert).toContainText('已改列為「兩邊都改過」');
    await expect(alert).not.toContainText('slot_closed');
  });

  test('a 409 with a server reason shows it instead of asking staff to call the manager (F-W12-35-b)', async ({
    page
  }) => {
    await mockReview(page, {
      decide: async (_decision, route) => {
        await route.fulfill({
          status: 409,
          json: {
            error: {
              code: 'CONFLICT',
              reason: 'SLOT_TOO_SOON',
              message: '這個時段已過或距現在不足 2 小時，請另選時段。'
            }
          }
        });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    await useGoogleTime(page);
    const alert = card(page, '測試患者 17 初診 止鼾').getByRole('alert');
    await expect(alert).toContainText('這個時段已過');
    await expect(alert).not.toContainText('通知維護者');
  });

  test('a list read failure keeps the session and offers to read again', async ({
    page
  }) => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await mockReview(page, {
      candidatesGet: async (count, route) => {
        if (count === 1) {
          await held;
          await route.fulfill({
            status: 503,
            json: { error: { code: 'SERVICE_UNAVAILABLE' } }
          });
          return true;
        }
        return false;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    await expect(page.getByText('正在讀取日曆資料…')).toBeVisible();
    release();
    await expect(page.getByRole('alert')).toContainText('目前無法讀取日曆資料');
    await expect(
      page.getByRole('button', { name: '用 Google 帳號登入' })
    ).toHaveCount(0);
    expect(
      await page.evaluate(() => sessionStorage.getItem('calPilotCsrf'))
    ).toBe('csrf_test_token');
    await page.getByRole('button', { name: '重新讀取' }).click();
    await expect(
      page.getByRole('heading', { name: '待確認的 Google 日曆變更' })
    ).toBeVisible();
  });

  test('correction mistakes are shown inside the dialog next to the field', async ({
    page
  }) => {
    await mockReview(page, {
      candidatesGet: async (_count, route) => {
        await route.fulfill({
          json: [
            {
              ...REVIEW_BASE,
              candidateId: 'cand_inv_009',
              kind: 'invalid_format',
              status: 'pending',
              displayLabel: '格式需修正',
              ...slot(15, 3),
              validationErrors: ['busy_reason_unknown'],
              before: null
            }
          ]
        });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    const dialog = await openSteps(page, '忙碌');
    await dialog.getByText('會議', { exact: true }).click();
    await dialog.getByRole('button', { name: '改時間' }).click();
    await dialog.getByLabel('結束時間').selectOption('10:00');
    await dialog.getByLabel('開始時間').selectOption('11:00');
    await dialog.getByRole('button', { name: '設成忙碌時段' }).click();
    await expect(dialog.getByRole('alert')).toHaveText(
      '忙碌結束時間必須晚於開始時間。'
    );
    const end = dialog.getByLabel('結束時間');
    await expect(end).toHaveAttribute('aria-invalid', 'true');
    await expect(end).toBeFocused();
  });

  test('an incomplete logout offers a retry instead of a Google login that cannot work', async ({
    page
  }) => {
    const state = await mockReview(page, {
      deleteSession: async (count, route) => {
        if (count > 1) return false;
        await route.fulfill({
          status: 503,
          json: { error: { code: 'SERVICE_UNAVAILABLE', message: 'down' } }
        });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    await page.getByRole('button', { name: '登出' }).click();
    const retry = page.getByRole('button', { name: '重試登出' });
    await expect(retry).toBeVisible();
    await expect(
      page.getByRole('button', { name: '用 Google 帳號登入' })
    ).toHaveCount(0);
    await page.reload();
    await expect(retry).toBeVisible();
    await expect(
      page.getByRole('button', { name: '用 Google 帳號登入' })
    ).toHaveCount(0);
    // SIGNOUT-CLEAR-ON-FAILURE-2026-12-21: the lock after reload carries the
    // same advice as the workbench, and the button repeats it, because a
    // failed retry leaves the status text unchanged and a screen reader may
    // not read it again.
    await expect(
      page.getByRole('status').filter({ hasText: '主管會請維護者停用帳號' })
    ).toBeVisible();
    await expect(retry).toHaveAccessibleDescription(
      '登出還沒完成，請按重試登出；完成前請留在這台電腦。手機遺失或離職，請通知主管，主管會請維護者停用帳號。'
    );
    await retry.click();
    await expect.poll(() => state.deletes).toBe(2);
    // A finished logout reloads into the normal boot (the init script
    // supplies a fresh synthetic session, so the review page opens again).
    await expect(
      page.getByRole('heading', { name: '待確認的 Google 日曆變更' })
    ).toBeVisible();
    await expect(page.getByRole('button', { name: '重試登出' })).toHaveCount(0);
    expect(
      await page.evaluate(() => sessionStorage.getItem('calPilotOut'))
    ).toBeNull();
  });
});

// CAL-UI-2: readability of the review page. Synthetic candidates only; every
// route is mocked. Line counts use a Range over the element's text, the same
// probe the 12/2 review used.
const readabilityProbe = () => {
  const lines = (node: Node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    return new Set(
      [...range.getClientRects()].map((rect) => Math.round(rect.top))
    ).size;
  };
  const shown = (selector: string) =>
    [...document.querySelectorAll(`.calendar-pilot-root ${selector}`)].filter(
      (node) => (node as HTMLElement).offsetParent !== null
    );
  const size = (node: Element) => parseFloat(getComputedStyle(node).fontSize);
  // The source, the date, the time and the action are one line each.
  const folded = (node: Element) =>
    [
      ...node.childNodes,
      ...(node.querySelector('.cp-value')?.children ?? [])
    ].some((part) => {
      if (part instanceof Element && part.matches('.cp-value')) return false;
      const tops = new Set<number>();
      const texts = document.createTreeWalker(part, NodeFilter.SHOW_TEXT);
      for (
        let text: Node | null =
          part.nodeType === Node.TEXT_NODE ? part : texts.nextNode();
        text !== null;
        text = texts.nextNode()
      )
        for (let at = 0; at < text.textContent!.length; at += 1) {
          const range = document.createRange();
          range.setStart(text, at);
          range.setEnd(text, at + 1);
          tops.add(Math.round(range.getBoundingClientRect().top));
        }
      return tops.size > 1;
    });
  return {
    overflow:
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
    brokenDatesOrTimes: shown('.cp-when')
      .filter((node) => lines(node) > 1)
      .map((node) => node.textContent),
    brokenButtons: shown('.cp-button')
      .filter(folded)
      .map((node) => node.textContent),
    brokenLabels: shown('.cp-filter, .cp-diff dt, .cp-side > :first-child')
      .filter((node) => lines(node.firstChild ?? node) > 1)
      .map((node) => node.textContent?.slice(0, 8)),
    shortButtons: shown('.cp-button')
      .filter((node) => node.getBoundingClientRect().height < 44)
      .map((node) => node.textContent),
    under16: shown(
      '.cp-subtle, .cp-diff dd, .cp-validation li, .cp-form label, .cp-filter'
    )
      .filter((node) => size(node) < 16)
      .map((node) => node.textContent),
    under14: shown('.cp-metric span, .cp-diff dt, .cp-badge')
      .filter((node) => size(node) < 14)
      .map((node) => node.textContent)
  };
};

// Every element inside a card stays inside the card's content box.
const cardOverflowProbe = () =>
  [...document.querySelectorAll('[data-candidates] > li')]
    .filter((card) => (card as HTMLElement).offsetParent !== null)
    .flatMap((card) => {
      const box = card.getBoundingClientRect();
      const style = getComputedStyle(card);
      const right =
        box.right -
        parseFloat(style.borderRightWidth) -
        parseFloat(style.paddingRight);
      return [...card.querySelectorAll('*')]
        .filter((node) => node.getBoundingClientRect().width > 0)
        .filter((node) => node.getBoundingClientRect().right > right + 0.5)
        .map(
          (node) =>
            `${card.querySelector('strong')?.textContent}: ${node.tagName}.${node.className} +${Math.round(node.getBoundingClientRect().right - right)}`
        );
    });

const overlaps = (a: DOMRect | null, b: DOMRect | null) =>
  a !== null &&
  b !== null &&
  a.left < b.right &&
  b.left < a.right &&
  a.top < b.bottom &&
  b.top < a.bottom;

test.describe('CAL-PILOT review readability (CAL-UI-2)', () => {
  test.beforeEach(async ({ page }) => {
    await suppressDailyNotice(page);
    await page.addInitScript((role) => {
      if (sessionStorage.getItem('calPilotCsrf') === null)
        sessionStorage.setItem('calPilotCsrf', 'csrf_test_token');
      sessionStorage.setItem('calPilotRole', role);
    }, calendarBookingRole);
  });

  for (const width of [320, 390, 600, 1024, 1280])
    test(`compares each field with its source and keeps dates, times, labels and buttons whole at ${width}px`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await mockReview(page);
      await page.goto('/staff?calendarPilot=1');
      const update = card(page, '測試患者 17 初診 止鼾');
      const time = update.locator('.cp-time');
      // The two values sit next to each other, each with its source and what
      // pressing it does, and the difference is written out.
      await expect(time.locator('dt')).toHaveText('時間 兩邊不同');
      await expect(time.locator('dd')).toHaveText([
        '診所 9月8日（日）14:00 保留診所的時間',
        'Google 日曆 9月9日（一）10:00 採用 Google 的時間'
      ]);
      // The title already says who: no line repeats it, and no internal id.
      await expect(update.locator('.cp-subtle')).toHaveCount(0);
      await expect(update).not.toContainText('apt_opaque_002');
      // A create has no clinic side: only the Google side is drawn.
      await expect(card(page, '忙碌：會議').locator('.cp-diff dd')).toHaveText([
        'Google 日曆 9月4日（三）09:00–09:30'
      ]);
      expect(await page.evaluate(readabilityProbe)).toEqual({
        overflow: 0,
        brokenDatesOrTimes: [],
        brokenButtons: [],
        brokenLabels: [],
        shortButtons: [],
        under16: [],
        under14: []
      });
      expect(await page.evaluate(cardOverflowProbe)).toEqual([]);
      // 「共 9 筆」 starts where the list heading starts (no idle side padding).
      await expect(page.getByRole('status')).toHaveText('共 9 筆');
      expect(
        await page.evaluate(() => {
          const range = document.createRange();
          range.selectNodeContents(
            document.querySelector('[data-status-line]')!
          );
          return Math.abs(
            range.getBoundingClientRect().left -
              document
                .querySelector('[data-candidates-heading]')!
                .getBoundingClientRect().left
          );
        })
      ).toBeLessThanOrEqual(1);
    });

  test('a phone sees the first decision, and the review page carries none of the maintainer tools', async ({
    page
  }) => {
    const state = await mockReview(page);
    // 390×664 is the iPhone's visible height with the Safari toolbar shown.
    await page.setViewportSize({ width: 390, height: 664 });
    await page.goto('/staff?calendarPilot=1');
    const first = page.locator('[data-candidates] > li').first();
    await expect(first).toBeVisible();
    // Title, both sides of the first compared field and the decision buttons.
    for (const part of [
      first.locator('strong').first(),
      first.locator('.cp-diff dd').last(),
      first.getByRole('button').last()
    ])
      expect(
        await part.evaluate((node) => node.getBoundingClientRect().bottom)
      ).toBeLessThanOrEqual(664);
    await expect(
      page.locator(
        '[data-sources], [data-appointment-form], [data-appointments], [data-availability]'
      )
    ).toHaveCount(0);
    expect(state.maintainerRequests).toEqual([]);
    // The sync metrics fold into one summary line on a phone.
    await expect(page.locator('[data-sync-details]')).not.toHaveAttribute(
      'open',
      ''
    );
    await expect(page.locator('[data-sync-summary]')).toHaveText(
      '日曆連線狀況'
    );
    // Healthy: no notice takes room above the cards.
    await expect(page.locator('[data-sync-notice]')).toHaveCount(0);
    // 320×568: the first card starts on the first screen (was 2.02 screens).
    await page.setViewportSize({ width: 320, height: 568 });
    expect(
      await first.evaluate(
        (node) => node.getBoundingClientRect().top + window.scrollY
      )
    ).toBeLessThan(568);
  });

  // P26：同步停了要直接說，不能只剩一張空清單。
  test('says when Google Calendar has stopped syncing', async ({ page }) => {
    await mockReview(page, {
      statusGet: async (_count, route) => {
        await route.fulfill({
          json: {
            health: 'healthy',
            activeSource: null,
            lastSuccessfulSyncAt: '2026-01-01T00:00:00.000Z',
            nextScheduledSyncAt: '2026-01-01T00:05:00.000Z',
            pendingCandidateCount: 5,
            conflictCount: 4,
            expiresAt: '2030-09-30T00:00:00.000Z'
          }
        });
        return true;
      }
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/staff?calendarPilot=1');
    const notice = page.locator('[data-stale-sync]');
    await expect(notice).toBeVisible();
    await expect(notice).toContainText(/已經 \d+ 天沒有同步/);
    // The summary is only a handle; the facts are inside once it is opened.
    await expect(page.locator('[data-sync-summary]')).toHaveText(
      '日曆連線狀況'
    );
    await page.locator('[data-sync-summary]').click();
    await expect(page.locator('[data-status-grid]')).toContainText(
      '同步狀態 已停止'
    );
    await expect(page.locator('[data-status-grid]')).toContainText('待確認 5');
    await expect(page.locator('[data-status-grid]')).toContainText(
      '兩邊都改過 4'
    );
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth
      )
    ).toBeLessThanOrEqual(0);
  });

  test('fades the decided card while the list is read again, then says all clear', async ({
    page
  }) => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.addInitScript(() =>
      sessionStorage.setItem('calPilotRole', 'manager')
    );
    const state = await mockReview(page, {
      role: 'manager',
      candidatesGet: async (count, route) => {
        if (count === 1) return false;
        await held;
        await route.fulfill({ json: [] });
        return true;
      },
      statusGet: async (count, route) => {
        if (count === 1) return false;
        await route.fulfill({
          json: {
            health: 'healthy',
            activeSource: null,
            lastSuccessfulSyncAt: '2030-09-04T01:00:00.000Z',
            nextScheduledSyncAt: '2030-09-04T01:05:00.000Z',
            pendingCandidateCount: 0,
            conflictCount: 0,
            expiresAt: '2030-09-30T00:00:00.000Z'
          }
        });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    const decided = card(page, '忙碌：教育訓練');
    await decided
      .getByRole('button', { name: '新增忙碌時段', exact: true })
      .click();
    await confirmBusy(page);
    await expect.poll(() => state.decisions.length).toBe(1);
    await expect(decided).toHaveAttribute('data-decided', '');
    release();
    await expect(decided).toHaveCount(0);
    const clear = page.locator('[data-lead][data-clear]');
    // The result message and the all-clear block are both readable.
    await expect(page.getByRole('status')).toHaveText(
      '已新增忙碌時段 9月10日（二）11:00–11:30。'
    );
    await expect(clear).toBeVisible();
    // 最大的那一句就是結論，全頁只有這一個標題；接下來會怎樣是下面的小字。
    await expect(clear.locator('h1')).toHaveText('日曆和診所都一致了');
    await expect(clear.locator('> span')).toHaveText([
      '有新的變更會列在這裡',
      /^上次同步 .*09:00$/
    ]);
    expect(await loosePieces(clear)).toEqual([]);
    // Same screen as the workbench's 「今天沒有預約」, clearly apart from the result
    // message above it.
    const gap = () =>
      clear.evaluate(
        (node) =>
          node.getBoundingClientRect().top -
          document.querySelector('[data-status-line]')!.getBoundingClientRect()
            .bottom
      );
    for (const [width, height] of [
      [320, 568],
      [390, 844],
      [844, 390],
      [1280, 800]
    ] as const) {
      await page.setViewportSize({ width, height });
      await expect
        .poll(() => clearLook(clear), `${width}×${height}`)
        .toEqual(CLEAR_LOOK);
      expect(await gap()).toBeGreaterThanOrEqual(8);
    }
    // One heading, and it says the result instead of 「不一樣的」.
    await expect(page.getByRole('heading')).toHaveText(['日曆和診所都一致了']);
    await expect(page.getByRole('heading')).toBeFocused();
    await expect(page).toHaveTitle('日曆和診所都一致了｜一森渼診所');
  });

  test('都處理完時，樹與字緊接在標題與更新時間下面，中間不空一行', async ({
    page
  }) => {
    await page.addInitScript(() =>
      sessionStorage.setItem('calPilotRole', 'manager')
    );
    await mockReview(page, {
      role: 'manager',
      candidatesGet: async (_count, route) => {
        await route.fulfill({ json: [] });
        return true;
      },
      statusGet: async (_count, route) => {
        await route.fulfill({
          json: {
            health: 'healthy',
            activeSource: null,
            lastSuccessfulSyncAt: '2030-09-04T01:00:00.000Z',
            nextScheduledSyncAt: '2030-09-04T01:05:00.000Z',
            pendingCandidateCount: 0,
            conflictCount: 0,
            expiresAt: '2030-09-30T00:00:00.000Z'
          }
        });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    const clear = page.locator('[data-lead][data-clear]');
    await expect(clear).toBeVisible();
    for (const width of [320, 375, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      const gap = async () =>
        (await clear.boundingBox())!.y -
        (await page
          .locator('.cp-head')
          .boundingBox()
          .then((box) => box!.y + box!.height));
      await expect.poll(gap, `${width}`).toBeGreaterThanOrEqual(8);
      expect(await gap(), `${width}`).toBeLessThanOrEqual(24);
      await expect.poll(() => clearLook(clear), `${width}`).toEqual(CLEAR_LOOK);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await doubleText(page);
    await expect.poll(() => clearLook(clear), '200%').toEqual(CLEAR_LOOK);
  });

  const ABOVE = '沒有要確認的變更上面還有要處理的。';
  for (const [unsent, title, below] of [
    ['none', '日曆和診所都一致了', /有新的變更會列在這裡/],
    // 讀不到、這個角色不能讀：上面沒有東西，不說上面還有。
    ['unreadable', '沒有要確認的變更', /^沒有要確認的變更$/],
    ['front desk', '沒有要確認的變更', /^沒有要確認的變更$/],
    // No successful read on record: an empty list proves nothing about Google.
    ['never read', '沒有要確認的變更', /^沒有要確認的變更$/],
    // 只讀到一部分、讀到的剛好沒有東西：其他的可能就有。
    ['unsent cut short', '沒有要確認的變更', ABOVE],
    ['notices cut short', '沒有要確認的變更', ABOVE],
    ['one unsent', '沒有要確認的變更', ABOVE]
  ] as const)
    test(`an empty list says everything matches only when nothing is unsent (${unsent})`, async ({
      page
    }) => {
      const role = unsent === 'front desk' ? 'front_desk' : 'manager';
      await page.addInitScript(
        (value) => sessionStorage.setItem('calPilotRole', value),
        role
      );
      await mockReview(page, {
        role,
        candidatesGet: async (_count, route) => {
          await route.fulfill({ json: [] });
          return true;
        },
        statusGet: async (_count, route) => {
          await route.fulfill({
            json: {
              health: 'healthy',
              activeSource: null,
              lastSuccessfulSyncAt:
                unsent === 'never read' ? null : '2030-09-04T01:00:00.000Z',
              nextScheduledSyncAt: '2030-09-04T01:05:00.000Z',
              pendingCandidateCount: 0,
              conflictCount: 0,
              expiresAt: '2030-09-30T00:00:00.000Z'
            }
          });
          return true;
        },
        deliveryFailures: async (_count, route) => {
          if (unsent === 'unsent cut short')
            await route.fulfill({ json: { items: [], truncated: true } });
          else if (unsent === 'one unsent')
            await route.fulfill({
              json: { items: UNSENT.items.slice(0, 1), truncated: false }
            });
          else if (unsent === 'unreadable')
            await route.fulfill({ status: 503, json: {} });
          else return false;
          return true;
        }
      });
      if (unsent === 'notices cut short')
        await page.route(
          '**/v1/appointments/calendar-takeover-notices',
          (route) => route.fulfill({ json: { items: [], truncated: true } })
        );
      await page.goto('/staff?calendarPilot=1');
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(title);
      await expect(page).toHaveTitle(`${title}｜一森渼診所`);
      // 樹和大字只給「都一致了」；其他的一句大小和一般標題一樣。
      const lead = page.locator('[data-lead]');
      await expect(lead).toHaveText(below);
      await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
      if (unsent === 'none')
        await expect(lead).toHaveAttribute('data-clear', '');
      else await expect(lead).not.toHaveAttribute('data-clear');
      const cut = unsent.endsWith('cut short');
      const area = page.locator('[data-undelivered]');
      await expect(area).toBeVisible({
        visible: cut || unsent === 'unreadable' || unsent === 'one unsent'
      });
      if (!cut) return;
      await expect(area).toContainText('還有其他筆沒有列出來，請通知維護者。');
      await expect(area.locator('h2')).toHaveCount(1);
      await expect(area.locator('ul')).toHaveCount(0);
      // 窄的手機、放大文字：「請通知維護者」整組換行。
      for (const [width, percent] of [
        [320, 100],
        [390, 200]
      ] as const) {
        await page.setViewportSize({ width, height: 844 });
        await doubleText(page, percent);
        expect(
          await linesOf(page, 'p:has-text("還有其他筆")', '請通知維護者'),
          `${width} ${percent}%`
        ).toBe(1);
      }
    });

  test('上面最後一筆按「知道了」、讀不到的再試一次讀到了：標題跟著改成都一致了', async ({
    page
  }) => {
    await page.addInitScript(() =>
      sessionStorage.setItem('calPilotRole', 'manager')
    );
    await mockReview(page, {
      role: 'manager',
      candidatesGet: async (_count, route) => {
        await route.fulfill({ json: [] });
        return true;
      },
      statusGet: async (_count, route) => {
        await route.fulfill({
          json: {
            health: 'healthy',
            activeSource: null,
            lastSuccessfulSyncAt: '2030-09-04T01:00:00.000Z',
            nextScheduledSyncAt: '2030-09-04T01:05:00.000Z',
            pendingCandidateCount: 0,
            conflictCount: 0,
            expiresAt: '2030-09-30T00:00:00.000Z'
          }
        });
        return true;
      },
      deliveryFailures: async (count, route) => {
        if (count > 1) return false;
        await route.fulfill({ status: 503, json: {} });
        return true;
      }
    });
    await page.route('**/v1/appointments/calendar-takeover-notices', (route) =>
      route.fulfill({
        json: { items: NOTICES.items.slice(0, 1), truncated: false }
      })
    );
    await page.goto('/staff?calendarPilot=1');
    const heading = page.getByRole('heading', { level: 1 });
    const lead = page.locator('[data-lead]');
    await expect(lead).toHaveText(ABOVE);
    await page.getByRole('button', { name: '知道了' }).click();
    await expect(lead).toHaveText('沒有要確認的變更');
    await page.getByRole('button', { name: '再試一次' }).click();
    await expect(heading).toHaveText('日曆和診所都一致了');
    await expect(heading).toBeFocused();
    await expect(lead).toHaveAttribute('data-clear', '');
    await expect(page).toHaveTitle('日曆和診所都一致了｜一森渼診所');
  });

  test('sending the next decision takes the last result off the page', async ({
    page
  }) => {
    let refuse = false;
    await mockReview(page, {
      decide: async (_decision, route) => {
        if (!refuse) return false;
        await route.fulfill({ status: 503, json: {} });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    const status = page.getByRole('status');
    await card(page, '忙碌：教育訓練')
      .getByRole('button', { name: '新增忙碌時段', exact: true })
      .click();
    await confirmBusy(page);
    await expect(status).toContainText('已新增忙碌時段');
    refuse = true;
    const failing = card(page, '忙碌：休假');
    await failing
      .getByRole('button', { name: '新增忙碌時段', exact: true })
      .click();
    await confirmBusy(page);
    await expect(failing.getByRole('alert')).toContainText('不確定');
    // Green 「已新增」 above a red failure would say two opposite things. The
    // earlier result only stays in its own place, with its own day and time.
    await expect(status).not.toContainText('已新增忙碌時段');
    await expect(failing).not.toContainText('已新增忙碌時段');
    await expect(page.locator('#cp-main').getByText('已新增')).toHaveText(
      /9月10日（二）/u
    );
  });

  test('a visit that already took place keeps its time and offers no 採用', async ({
    page
  }) => {
    await page.clock.setFixedTime(new Date('2030-09-09T07:00:00.000Z'));
    const moved = (id: string) => ({
      ...REVIEW_BASE,
      candidateId: `cand_${id}`,
      kind: 'update_appointment',
      status: 'pending',
      displayLabel: '診所預約',
      appointmentId: `apt_${id}`,
      ...slot(11, 2),
      before: { kind: 'appointment', displayLabel: '診所預約', ...slot(9, 2) }
    });
    const state = await mockReview(page);
    state.candidates = ['done', 'open', 'unread'].map(moved);
    for (const [id, status] of [
      ['done', 'completed'],
      ['open', 'confirmed']
    ])
      await page.route(`**/v1/bookings/apt_${id}`, (route) =>
        route.fulfill({
          json: {
            appointmentId: `apt_${id}`,
            status,
            ...slot(9, 2),
            bookingKind: 'initial',
            slotId: `slot_${id}`,
            patientId: `patient_${id}`
          }
        })
      );
    await page.goto('/staff?calendarPilot=1');
    const done = page.locator('[data-candidate-id="cand_done"]');
    await expect(done.locator('.cp-detail')).toContainText(
      '已經看完，時間不能再改。'
    );
    await expect(done.getByRole('button')).toHaveCount(1);
    // Still open, or the booking could not be read: both choices stay.
    for (const id of ['open', 'unread'])
      await expect(
        page
          .locator(`[data-candidate-id="cand_${id}"]`)
          .getByRole('button', { name: '採用 Google 的時間' })
      ).toBeVisible();
    await done.getByRole('button', { name: '保留診所的時間' }).click();
    await page
      .getByRole('dialog')
      .getByRole('button', { name: '保留診所的時間' })
      .click();
    await expect
      .poll(() => state.decisions)
      .toMatchObject([{ candidateId: 'cand_done', action: 'reject' }]);
  });

  test('deciding one change reads no other booking again; 重新整理資料 and a refused decision do', async ({
    page
  }) => {
    await page.clock.setFixedTime(new Date('2030-09-09T07:00:00.000Z'));
    const ids = ['one', 'two', 'three', 'four'];
    const moved = (id: string) => ({
      ...REVIEW_BASE,
      candidateId: `cand_${id}`,
      kind: 'update_appointment',
      status: 'pending',
      displayLabel: '診所預約',
      appointmentId: `apt_${id}`,
      ...slot(11, 2),
      before: { kind: 'appointment', displayLabel: '診所預約', ...slot(9, 2) }
    });
    const statuses = new Map(ids.map((id) => [id, 'confirmed']));
    const state = await mockReview(page, {
      // The server has the last word: a visit that has started is refused.
      decide: async ({ candidateId, action }, route) => {
        const id = candidateId.replace('cand_', '');
        if (action !== 'accept' || statuses.get(id) === 'confirmed')
          return false;
        await route.fulfill({ status: 409, json: {} });
        return true;
      }
    });
    state.candidates = ids.map(moved);
    const reads: string[] = [];
    await page.route('**/v1/bookings/apt_*', (route) => {
      const id = new URL(route.request().url()).pathname.split('apt_')[1] ?? '';
      reads.push(id);
      return route.fulfill({
        json: {
          appointmentId: `apt_${id}`,
          status: statuses.get(id),
          ...slot(9, 2),
          bookingKind: 'initial',
          slotId: `slot_${id}`,
          patientId: `patient_${id}`
        }
      });
    });
    const cardOf = (id: string) =>
      page.locator(`[data-candidate-id="cand_${id}"]`);
    const takeReads = () => reads.splice(0).sort();
    const decide = async (id: string, name: string) => {
      await cardOf(id).getByRole('button', { name }).click();
      await page.getByRole('dialog').getByRole('button', { name }).click();
    };
    await page.goto('/staff?calendarPilot=1');
    await expect(cardOf('four')).toBeVisible();
    expect(takeReads()).toEqual([...ids].sort());

    // One done: the list is read again, the three bookings already known are not.
    await decide('one', '保留診所的時間');
    await expect(cardOf('one')).toHaveCount(0);
    await expect(cardOf('four')).toBeVisible();
    expect(state.candidateReads).toBe(2);
    expect(takeReads()).toEqual([]);

    // Someone checks the patient in meanwhile: the server refuses, and only
    // that booking is read again, so the card stops offering 採用.
    statuses.set('two', 'arrived');
    await decide('two', '採用 Google 的時間');
    await expect(cardOf('two').locator('.cp-detail')).toContainText(
      '已經到診，時間不能再改。'
    );
    await expect(
      cardOf('two').getByRole('button', { name: '採用 Google 的時間' })
    ).toHaveCount(0);
    expect(takeReads()).toEqual(['two']);

    // 重新整理資料 asks for everything again.
    statuses.set('three', 'completed');
    await page.getByRole('button', { name: '重新整理資料' }).click();
    await expect(cardOf('three').locator('.cp-detail')).toContainText(
      '已經看完，時間不能再改。'
    );
    expect(takeReads()).toEqual(['four', 'three', 'two']);
  });

  test('a clinic time the list left out is read from the booking, or can be read again from the card', async ({
    page
  }) => {
    await page.setViewportSize({ width: 390, height: 664 });
    const moved = (id: string) => ({
      ...REVIEW_BASE,
      candidateId: `cand_${id}`,
      kind: 'update_appointment',
      status: 'pending',
      displayLabel: '診所預約',
      appointmentId: `apt_${id}`,
      ...slot(11, 2),
      before: null
    });
    const state = await mockReview(page);
    state.candidates = ['read', 'later', 'gone'].map(moved);
    let status = 503;
    const booking = (id: string, bookingStatus: string) => ({
      appointmentId: `apt_${id}`,
      status: bookingStatus,
      ...slot(9, 2),
      bookingKind: 'initial',
      slotId: `slot_${id}`,
      patientId: `patient_${id}`
    });
    await page.route('**/v1/bookings/apt_read', (route) =>
      route.fulfill({ json: booking('read', 'confirmed') })
    );
    await page.route('**/v1/bookings/apt_later', (route) =>
      route.fulfill({
        status,
        json: status === 200 ? booking('later', 'confirmed') : {}
      })
    );
    await page.route('**/v1/bookings/apt_gone', (route) =>
      route.fulfill({ json: booking('gone', 'cancelled') })
    );
    await page.goto('/staff?calendarPilot=1');
    const cardOf = (id: string) =>
      page.locator(`[data-candidate-id="cand_${id}"]`);
    const clinicOf = (id: string) => cardOf(id).locator('.cp-diff dd').first();

    await expect(clinicOf('read')).toHaveText(
      '診所 9月9日（一）10:00 保留診所的時間'
    );
    await expect(
      cardOf('read').getByRole('button', { name: '重新讀取' })
    ).toHaveCount(0);
    // A cancelled booking's old time is not the clinic's time.
    await expect(clinicOf('gone')).toHaveText(
      '診所 現在讀不到時間 保留診所的時間'
    );

    await expect(clinicOf('later')).toHaveText(
      '診所 現在讀不到時間 保留診所的時間'
    );
    const again = cardOf('later').getByRole('button', { name: '重新讀取' });
    await expect(again).toHaveClass(/cp-button-primary/u);
    await expect(cardOf('later')).toContainText(
      '請先按「重新讀取」，讀到時間再決定。'
    );
    // Both decisions stay usable: the server still refuses what cannot change.
    for (const name of ['保留診所的時間', '採用 Google 的時間'])
      await expect(cardOf('later').getByRole('button', { name })).toBeEnabled();
    await expect(cardOf('later').getByRole('button').first()).toHaveText(
      '重新讀取'
    );
    // Still unreadable: the focus stays on this card, not at the page top.
    await again.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('status')).toContainText('已讀取最新的清單');
    await expect(again).toBeFocused();

    status = 200;
    await page.keyboard.press('Enter');
    await expect(clinicOf('later')).toHaveText(
      '診所 9月9日（一）10:00 保留診所的時間'
    );
    await expect(again).toHaveCount(0);
    await expect(cardOf('later').locator('strong')).toBeFocused();
    expect(state.decisions).toEqual([]);
  });

  test('a page that cannot load still has a way back to the workbench', async ({
    page
  }) => {
    await mockReview(page, {
      candidatesGet: async (_count, route) => {
        await route.fulfill({ status: 503, json: {} });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    await expect(page.locator('[data-reload]')).toBeVisible();
    await expect(
      page.getByRole('link', { name: '返回工作臺' })
    ).toHaveAttribute('href', '/staff');
  });

  test('waits for the first sync instead of saying nothing is pending', async ({
    page
  }) => {
    await mockReview(page, {
      candidatesGet: async (_count, route) => {
        await route.fulfill({ json: [] });
        return true;
      },
      statusGet: async (_count, route) => {
        await route.fulfill({
          json: {
            health: 'syncing',
            activeSource: null,
            lastSuccessfulSyncAt: null,
            nextScheduledSyncAt: null,
            pendingCandidateCount: 0,
            conflictCount: 0,
            expiresAt: '2030-09-30T00:00:00.000Z'
          }
        });
        return true;
      }
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/staff?calendarPilot=1');
    await expect(page.locator('[data-sync-summary]')).toHaveText(
      '日曆連線狀況'
    );
    await expect(page.locator('[data-lead]')).toHaveText(
      '還在等第一次同步，完成後才會列出變更。'
    );
    // Not finished work: it must not look like the all-clear block.
    await expect(page.locator('[data-lead]')).not.toHaveAttribute('data-clear');
    await expect(page.locator('[data-candidates]')).toBeEmpty();
    // The count line is filled one frame after the list; give it that frame
    // before saying it stays empty.
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        )
    );
    await expect(page.locator('[data-status-line]')).toHaveText('');
  });

  test('shows the last and next sync in Taipei time and reads the list again on request', async ({
    page
  }) => {
    const state = await mockReview(page, {
      statusGet: async (_count, route) => {
        await route.fulfill({
          json: {
            health: 'healthy',
            activeSource: null,
            lastSuccessfulSyncAt: '2030-09-04T01:00:00.000Z',
            nextScheduledSyncAt: '2030-09-04T01:05:00.000Z',
            pendingCandidateCount: state.candidates.filter(
              ({ status }) => status === 'pending'
            ).length,
            conflictCount: state.candidates.filter(
              ({ status }) => status === 'conflict'
            ).length,
            expiresAt: '2030-09-30T00:00:00.000Z'
          }
        });
        return true;
      }
    });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/staff?calendarPilot=1');
    const metrics = page.locator('[data-status-grid]');
    // Healthy: nothing but 「更新於」 takes room; the facts open on request.
    await expect(metrics).toBeHidden();
    await expect(page.locator('.cp-head .sync-line')).toHaveText(
      /^更新於 \d{2}:\d{2}\s*重新整理資料\s*$/
    );
    await page.locator('[data-sync-summary]').click();
    await expect(metrics).toBeVisible();
    await expect(metrics).toContainText('上次同步 9月4日（三）09:00');
    await expect(metrics).toContainText('下次同步 9月4日（三）09:05');
    await expect(metrics).toContainText('測試結束 9月30日（一）08:00');
    // Date and time share one line in every metric, with no blank line
    // between them.
    expect(
      await metrics.locator('.cp-metric > strong').evaluateAll((nodes) =>
        nodes.map((node) => {
          const range = document.createRange();
          range.selectNodeContents(node);
          // A new line starts below everything drawn so far: digits and
          // Chinese come from different fonts, so tops differ on one line.
          let lines = 0;
          let bottom = -Infinity;
          for (const rect of [...range.getClientRects()].sort(
            (a, b) => a.top - b.top
          )) {
            if (rect.top >= bottom - 1) lines += 1;
            bottom = Math.max(bottom, rect.bottom);
          }
          return lines;
        })
      )
    ).toEqual([1, 1, 1, 1, 1, 1]);
    await expect(page.locator('[data-sync-notice]')).toHaveCount(0);
    await expect(page.locator('[data-stale-sync]')).toHaveCount(0);
    const reads = state.candidateReads;
    await page.getByRole('button', { name: '重新整理資料' }).click();
    await expect.poll(() => state.candidateReads).toBe(reads + 1);
    await expect(page.getByRole('status')).toHaveText('已讀取最新的清單。');
    await expect(
      page.getByRole('button', { name: '重新整理資料' })
    ).toBeFocused();
    // The same message again: the live region is emptied first and the text
    // returns a frame later, so a screen reader announces it a second time.
    await page.evaluate(() => {
      const line = document.querySelector('[data-status-line]')!;
      const seen: string[] = [];
      Object.assign(window, { statusTexts: seen });
      // 句子裡有看不見的可換行記號，比對時不算。
      new MutationObserver(() =>
        seen.push(line.textContent.replaceAll('\u200b', ''))
      ).observe(line, { childList: true, characterData: true, subtree: true });
    });
    const statusTexts = () =>
      page.evaluate(
        () => (window as unknown as { statusTexts: string[] }).statusTexts
      );
    await page.getByRole('button', { name: '重新整理資料' }).click();
    await expect.poll(() => state.candidateReads).toBe(reads + 2);
    await expect.poll(statusTexts).toEqual(['', '已讀取最新的清單。']);
  });

  test('a refresh that cannot reach the server stays on the page; a 401 goes back to sign-in', async ({
    page
  }) => {
    let mode: 'ok' | 'offline' | 'expired' = 'ok';
    await mockReview(page, {
      candidatesGet: async (_count, route) => {
        if (mode === 'offline') {
          await route.abort('internetdisconnected');
          return true;
        }
        if (mode === 'expired') {
          await route.fulfill({
            status: 401,
            json: { error: { code: 'AUTHENTICATION_REQUIRED' } }
          });
          return true;
        }
        return false;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    // Switch the mock only after the first read has finished.
    await expect(card(page, '測試患者 17 初診 止鼾')).toBeVisible();
    const refresh = page.getByRole('button', { name: '重新整理資料' });
    mode = 'offline';
    await refresh.click();
    const tools = page.locator('.cp-head');
    await expect(tools.getByRole('alert')).toContainText('網路連線中斷');
    await expect(card(page, '測試患者 17 初診 止鼾')).toBeVisible();
    await expect(refresh).toBeFocused();
    expect(
      await page.evaluate(() => sessionStorage.getItem('calPilotCsrf'))
    ).toBe('csrf_test_token');
    mode = 'expired';
    await refresh.click();
    await expect(
      page.getByRole('button', { name: '用 Google 帳號登入' })
    ).toBeVisible({ timeout: 15_000 });
  });

  // 連上了卻一直沒有回答，或回答到一半就停：都不能讓畫面永遠停在「讀取中」。
  for (const stuck of ['no answer', 'half an answer'] as const)
    test(`a read with ${stuck} for 30 seconds says the network failed and can be tried again`, async ({
      page
    }) => {
      await page.addInitScript((half) => {
        const waits: number[] = [];
        Object.assign(window, { waits });
        const timeout = AbortSignal.timeout.bind(AbortSignal);
        const isStuck = () =>
          (window as unknown as { stuck?: boolean }).stuck === true;
        // 只有卡住的那一次縮短；其他照原本的時限，慢的機器才不會把正常的讀取也切斷。
        AbortSignal.timeout = (ms) => {
          waits.push(ms);
          return timeout(isStuck() ? 200 : ms);
        };
        const real = window.fetch.bind(window);
        window.fetch = (input, init) => {
          if (!isStuck()) return real(input, init);
          const { signal } = init!;
          if (!half)
            return new Promise((_, reject) =>
              signal!.addEventListener('abort', () =>
                reject(signal!.reason as Error)
              )
            );
          return Promise.resolve(
            new Response(
              new ReadableStream({
                start: (body) =>
                  signal!.addEventListener('abort', () =>
                    body.error(signal!.reason)
                  )
              })
            )
          );
        };
      }, stuck === 'half an answer');
      const state = await mockReview(page);
      await page.goto('/staff?calendarPilot=1');
      await expect(card(page, '測試患者 17 初診 止鼾')).toBeVisible();
      const refresh = page.getByRole('button', { name: '重新整理資料' });
      const stop = (on: boolean) =>
        page.evaluate((value) => Object.assign(window, { stuck: value }), on);
      await stop(true);
      await refresh.click();
      await expect(page.locator('.cp-head').getByRole('alert')).toContainText(
        '網路連線中斷'
      );
      await expect(card(page, '測試患者 17 初診 止鼾')).toBeVisible();
      expect(
        await page.evaluate(
          () => (window as unknown as { waits: number[] }).waits
        )
      ).toContain(30_000);
      await stop(false);
      const reads = state.candidateReads;
      await refresh.click();
      await expect.poll(() => state.candidateReads).toBeGreaterThan(reads);
      await expect(page.getByRole('status')).toContainText('已讀取最新的');
    });

  test('names the page, skips to the content without changing the address and counts a filter', async ({
    page
  }) => {
    await mockReview(page);
    await page.goto('/staff?calendarPilot=1');
    await expect(
      page.getByRole('heading', { name: '待確認的 Google 日曆變更' })
    ).toBeVisible();
    await expect(page).toHaveTitle('日曆和診所不一樣的｜一森渼診所');
    const before = page.url();
    await page.keyboard.press('Tab');
    const skip = page.getByRole('link', { name: '跳至主要內容' });
    await expect(skip).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('#cp-main')).toBeFocused();
    expect(page.url()).toBe(before);
    // main is focusable only while the skip link has sent focus there.
    await page.keyboard.press('Tab');
    await expect(page.locator('#cp-main')).not.toHaveAttribute('tabindex');
    const count = page.getByRole('status');
    await expect(count).toHaveText('共 9 筆');
    const filter = page.locator('[data-candidate-filter]').getByRole('button');
    await expect(filter).toHaveText([
      '全部 9',
      '預約 4',
      '忙碌 4',
      '要看一下 1'
    ]);
    await page.getByRole('button', { name: '要看一下 1' }).click();
    await expect(count).toHaveText('要看一下 1 筆，全部 9 筆');
    await expect(
      page.locator('[data-candidates] > li:not([hidden])')
    ).toHaveCount(1);
    // Keyboard: Tab to a pill and Space picks it, like a mouse click.
    await page.getByRole('button', { name: '全部 9' }).focus();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: '預約 4' })).toBeFocused();
    await page.keyboard.press('Space');
    await expect(count).toHaveText('預約 4 筆，全部 9 筆');
    await expect(page.getByRole('button', { name: '預約 4' })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
    await expect(
      page.getByRole('button', { name: '要看一下 1' })
    ).toHaveAttribute('aria-pressed', 'false');
    await page.getByRole('button', { name: '全部 9' }).click();
    await expect(count).toHaveText('共 9 筆');
  });

  // clear-banner.css is decoration that arrives after the first paint. It once
  // set the size of the page heading, so the list jumped 8px at 390 and 50px at 320.
  for (const width of [320, 390, 1280])
    test(`the late decoration sheet moves nothing at ${width}px`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 844 });
      let release = () => {};
      const gate = new Promise<void>((resolve) => (release = resolve));
      await page.route('**/clear-banner*.css', async (route) => {
        await gate;
        await route.continue();
      });
      await mockReview(page);
      // The held sheet can hold the load event too.
      await page.goto('/staff?calendarPilot=1', {
        waitUntil: 'domcontentloaded'
      });
      await expect(page.locator('[data-lead]')).toContainText('9 筆要確認');
      const applied = () =>
        page.evaluate(() =>
          [...document.styleSheets].some(
            ({ href, disabled, media }) =>
              href?.includes('clear-banner') &&
              !disabled &&
              media.mediaText !== 'not all'
          )
        );
      const boxes = () =>
        page.evaluate(() =>
          ['.cp-head h1', '.cp-head .sync-line', '[data-candidates]'].map(
            (selector) => {
              const box = document
                .querySelector(selector)!
                .getBoundingClientRect();
              return [box.top + window.scrollY, box.height].map(Math.round);
            }
          )
        );
      const before = await boxes();
      expect(await applied()).toBe(false);
      release();
      await expect.poll(applied).toBe(true);
      // Reduced motion switches transitions off but keeps animations, at 0.01ms.
      // Measure once whatever is still running has finished.
      await page.evaluate(() =>
        Promise.all(
          document
            .getAnimations()
            .map(({ finished }) => finished.catch(() => undefined))
        ).then(() => undefined)
      );
      expect(await boxes()).toEqual(before);
    });

  for (const width of [390, 1280])
    test(`the lead line fills the row the result message takes over at ${width}px`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await mockReview(page);
      await page.goto('/staff?calendarPilot=1');
      await expect(page.locator('[data-lead]')).toContainText('9 筆要確認');
      const tops = () =>
        page.evaluate(() =>
          ['[data-status-line]', '[data-lead]', '[data-candidates]'].map(
            (selector) =>
              Math.round(
                document.querySelector(selector)!.getBoundingClientRect().top +
                  window.scrollY
              )
          )
        );
      const [line, lead, list] = await tops();
      expect(Math.abs(line! - lead!)).toBeLessThanOrEqual(1);
      await page.getByRole('button', { name: '重新整理資料' }).click();
      await expect(page.getByRole('status')).toHaveText('已讀取最新的清單。');
      await expect(page.locator('[data-lead]')).toBeHidden();
      // The list stays where it was: nothing jumps under a finger.
      expect(Math.abs((await tops())[2]! - list!)).toBeLessThanOrEqual(1);
    });

  for (const viewport of [
    { width: 390, height: 664 },
    { width: 1280, height: 800 }
  ])
    test(`the result message never covers 登出, 重新整理 or the focused control at ${viewport.width}px`, async ({
      page
    }) => {
      await page.setViewportSize(viewport);
      await mockReview(page);
      await page.goto('/staff?calendarPilot=1');
      const rect = (selector: string) =>
        page.evaluate(
          (target) =>
            document.querySelector(target)?.getBoundingClientRect().toJSON() ??
            null,
          selector
        );
      const covered = async () => {
        const line = await rect('[data-status-line]');
        return {
          // 手機的登出在底部選單的「更多」裡。
          logout: overlaps(
            line,
            await rect(
              viewport.width < 768 ? '#workspace-navigation' : '[data-logout]'
            )
          ),
          refresh: overlaps(line, await rect('[data-refresh]')),
          focused: await page.evaluate(() => {
            const line = document
              .querySelector('[data-status-line]')!
              .getBoundingClientRect();
            const focused = document.activeElement!.getBoundingClientRect();
            return (
              document.activeElement !== document.body &&
              focused.top < line.bottom &&
              line.top < focused.bottom &&
              focused.left < line.right &&
              line.left < focused.right
            );
          })
        };
      };
      // At the top of the page: refresh and read the message.
      await page.getByRole('button', { name: '重新整理資料' }).click();
      await expect(page.getByRole('status')).toHaveText('已讀取最新的清單。');
      expect(await covered()).toEqual({
        logout: false,
        refresh: false,
        focused: false
      });
      // Deep in the list: the decision button sits at the top of the screen,
      // where the pinned message appears; the next card's title moves clear.
      const approve = card(page, '忙碌：教育訓練').getByRole('button', {
        name: '新增忙碌時段',
        exact: true
      });
      await approve.evaluate((node) =>
        window.scrollTo({
          top: window.scrollY + node.getBoundingClientRect().top - 20,
          behavior: 'instant'
        })
      );
      await approve.click();
      await confirmBusy(page);
      await expect(page.getByRole('status')).toHaveText(
        '已新增忙碌時段 9月10日（二）11:00–11:30。'
      );
      await expect(card(page, '忙碌：休假').locator('strong')).toBeFocused();
      await expect.poll(covered).toEqual({
        logout: false,
        refresh: false,
        focused: false
      });
    });

  test('clicking card text after a decision does not pull the page away', async ({
    page
  }) => {
    await page.setViewportSize({ width: 390, height: 664 });
    await mockReview(page);
    await page.goto('/staff?calendarPilot=1');
    const decided = card(page, '忙碌：教育訓練');
    await decided.scrollIntoViewIfNeeded();
    await decided.evaluate((node) =>
      window.scrollTo({
        top: window.scrollY + node.getBoundingClientRect().top - 200,
        behavior: 'instant'
      })
    );
    await decided
      .getByRole('button', { name: '新增忙碌時段', exact: true })
      .click();
    await confirmBusy(page);
    await expect(page.getByRole('status')).toHaveText(
      '已新增忙碌時段 9月10日（二）11:00–11:30。'
    );
    const next = card(page, '忙碌：休假');
    await expect(next.locator('strong')).toBeFocused();
    const before = await page.evaluate(() => window.scrollY);
    await next.locator('.cp-subtle').first().click();
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(resolve))
    );
    expect(await page.evaluate(() => window.scrollY)).toBe(before);
  });

  test('a decision in progress locks the whole card', async ({ page }) => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const state = await mockReview(page, {
      decide: async () => {
        await held;
        return false;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    const update = card(page, '測試患者 17 初診 止鼾');
    await useGoogleTime(page);
    await expect(update).toHaveAttribute('aria-busy', 'true');
    const keep = update.getByRole('button', { name: '保留診所的時間' });
    await expect(keep).toHaveAttribute('aria-disabled', 'true');
    // aria-disabled controls are not actionable for Playwright; fire the click.
    await keep.dispatchEvent('click');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(state.decisions).toHaveLength(1);
    release();
    await expect(update).toHaveCount(0);
    expect(state.decisions).toHaveLength(1);
  });

  test('a decision in progress also holds 建立預約 on that card, and a step sheet never sends a second one', async ({
    page
  }) => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const state = await mockReview(page, {
      decide: async () => {
        await held;
        return false;
      },
      candidatesGet: async (_count, route) => {
        await route.fulfill({
          json: [
            {
              ...REVIEW_BASE,
              candidateId: 'cand_unm_012',
              kind: 'unmatched',
              status: 'unmatched',
              displayLabel: '未對應事件',
              ...slot(4, 6),
              before: null,
              suggestedPatientId: 'patient_opaque_001',
              suggestedPatientName: '合成患者甲'
            },
            {
              ...REVIEW_BASE,
              candidateId: 'cand_inv_013',
              kind: 'invalid_format',
              status: 'pending',
              displayLabel: '格式需修正',
              ...slot(15, 3),
              validationErrors: ['title_format_invalid'],
              before: null
            }
          ]
        });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    const unmatched = card(page, '建議對應：合成患者甲');
    const createBooking = unmatched.getByRole('button', {
      name: '為合成患者甲建立預約'
    });
    await expect(createBooking).toBeEnabled();
    await unmatched.getByRole('button', { name: '標記已處理' }).click();
    await page
      .getByRole('dialog', { name: '標記已處理？' })
      .getByRole('button', { name: '標記已處理' })
      .click();
    await expect(unmatched).toHaveAttribute('aria-busy', 'true');
    await expect(createBooking).toHaveAttribute('aria-disabled', 'true');
    // aria-disabled controls are not actionable for Playwright; fire the
    // click in the page. A handoff disables the button during that click.
    expect(
      await createBooking.evaluate((node) => {
        node.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        return (node as HTMLButtonElement).disabled;
      })
    ).toBe(false);
    await expect(page).toHaveTitle('日曆和診所不一樣的｜一森渼診所');
    await expect(
      page.getByRole('heading', { name: '待確認的 Google 日曆變更' })
    ).toBeVisible();

    const invalid = card(page, '格式需修正');
    const steps = await openSteps(page, '都不是', invalid);
    const refuse = steps.locator('.cp-button-primary');
    await refuse.click();
    await expect(refuse).toHaveAttribute('aria-disabled', 'true');
    await refuse.dispatchEvent('click');
    // 關掉步驟單：那張卡片還鎖著，三列都打不開第二張。
    await page.keyboard.press('Escape');
    await expect(steps).toHaveCount(0);
    await expect(invalid).toHaveAttribute('aria-busy', 'true');
    for (const row of await invalid.locator('[data-ask]').all())
      await row.dispatchEvent('click');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    release();
    await expect.poll(() => state.decisions.length).toBe(2);
    expect(state.decisions.map((decision) => decision.action)).toEqual([
      'reject',
      'reject'
    ]);
  });

  test('deciding the first card at the top brings the next card whole into view, clear of the status line', async ({
    page
  }) => {
    await page.setViewportSize({ width: 390, height: 664 });
    await mockReview(page);
    await page.goto('/staff?calendarPilot=1');
    const first = card(page, '忙碌：會議');
    await expect(first).toBeVisible();
    await first
      .getByRole('button', { name: '新增忙碌時段', exact: true })
      .click();
    await confirmBusy(page);
    await expect(page.getByRole('status')).toHaveText(
      '已新增忙碌時段 9月4日（三）09:00–09:30。'
    );
    // The next card sits partly below the fold: the page scrolls it
    // whole into view (the top bar may leave the screen; nothing sticky may
    // cover it).
    const next = card(page, '測試患者 17 初診 止鼾');
    await expect(next.locator('strong')).toBeFocused();
    await settledScroll(page);
    for (const choice of await next.getByRole('button').all())
      await expect(choice).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(focusPlacementProbe)).toEqual({
      whole: true,
      underStatus: false,
      topbarUnderStatus: false
    });
  });

  test('a next card half under the pinned status line is brought out from under it', async ({
    page
  }) => {
    await page.setViewportSize({ width: 390, height: 664 });
    await mockReview(page);
    await page.goto('/staff?calendarPilot=1');
    const approve = card(page, '忙碌：教育訓練').getByRole('button', {
      name: '新增忙碌時段',
      exact: true
    });
    await expect(approve).toBeVisible();
    // Its top 20px above the screen. The next card takes its place, so the
    // title that gets focus starts above the screen, behind the pinned message.
    await approve.evaluate((node) =>
      window.scrollTo({
        top: window.scrollY + node.getBoundingClientRect().top + 20,
        behavior: 'instant'
      })
    );
    await settledScroll(page);
    // Click it where it is; Playwright would scroll it into view first.
    await approve.evaluate((node) => (node as HTMLButtonElement).click());
    await confirmBusy(page);
    await expect(page.getByRole('status')).toHaveText(
      '已新增忙碌時段 9月10日（二）11:00–11:30。'
    );
    await expect(card(page, '忙碌：休假').locator('strong')).toBeFocused();
    await settledScroll(page);
    await expect
      .poll(() => page.evaluate(focusPlacementProbe))
      .toEqual({
        whole: true,
        underStatus: false,
        topbarUnderStatus: false
      });
  });

  // 盲測 12/17 P1：320 寬放大兩倍時，客人欄只剩半個字寬，選了誰看不到，可能幫錯人建立預約。
  test('補上資料 at 320 with 200% text: the customer picker fills the dialog and the chosen name shows whole', async ({
    page
  }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await mockReview(page, {
      candidatesGet: async (_count, route) => {
        await route.fulfill({
          json: [
            {
              ...REVIEW_BASE,
              candidateId: 'cand_inv_320',
              kind: 'invalid_format',
              status: 'pending',
              displayLabel: '格式需修正',
              startsAt: null,
              endsAt: null,
              validationErrors: ['title_format_invalid'],
              before: null
            }
          ]
        });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    await doubleText(page);
    const dialog = await openCorrection(page);
    const patient = dialog.getByLabel('客人');
    await patient.selectOption('A17');
    const fit = await patient.evaluate((node) => {
      const select = node as HTMLSelectElement;
      const box = select.getBoundingClientRect();
      const frame = select
        .closest('[role="dialog"], dialog')!
        .getBoundingClientRect();
      // 選到的那一項要整個放得下：用欄位自己的字型量文字寬，扣掉左右內距（含箭頭的位置）。
      const style = getComputedStyle(select);
      const context = document.createElement('canvas').getContext('2d')!;
      context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      return {
        inside: box.left >= frame.left - 0.5 && box.right <= frame.right + 0.5,
        share: box.width / frame.width,
        text: context.measureText(select.selectedOptions[0]!.textContent ?? '')
          .width,
        room:
          box.width -
          parseFloat(style.paddingLeft) -
          parseFloat(style.paddingRight)
      };
    });
    // The line above the fields wraps inside the dialog as well.
    expect(
      await dialog.evaluate((node) => node.scrollWidth - node.clientWidth)
    ).toBeLessThanOrEqual(0);
    expect(fit.inside, JSON.stringify(fit)).toBe(true);
    expect(fit.share, JSON.stringify(fit)).toBeGreaterThanOrEqual(0.8);
    expect(fit.text, JSON.stringify(fit)).toBeLessThanOrEqual(fit.room);
  });

  test('the correction dialog picks a day first, groups the times and keeps 關閉 beside the title', async ({
    page
  }) => {
    await page.setViewportSize({ width: 390, height: 664 });
    await mockReview(page, {
      candidatesGet: async (_count, route) => {
        await route.fulfill({
          json: [
            {
              ...REVIEW_BASE,
              candidateId: 'cand_inv_011',
              kind: 'invalid_format',
              status: 'pending',
              displayLabel: '格式需修正',
              ...slot(15, 3),
              validationErrors: ['title_format_invalid'],
              before: null
            }
          ]
        });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    // The card does not repeat 格式需修正 in its own subtitle.
    await expect(card(page, '格式需修正')).not.toContainText('格式需修正');
    const dialog = await openCorrection(page);
    await expect(dialog).toContainText('Google 日曆：9月15日（日）11:00–11:30');
    // Both selects sit inside their own visible <label>.
    const day = dialog.locator('label > select[data-slot-day]');
    const time = dialog.locator('label > select[name="startsAt"]');
    await expect(day.locator('xpath=..')).toContainText('日期');
    await expect(time.locator('xpath=..')).toContainText('時間（只列可約的）');
    expect(await loosePieces(dialog)).toEqual([]);
    const shape = (select: typeof day) =>
      select.evaluate((node) => ({
        options: node.querySelectorAll('option').length,
        ungrouped: node.querySelectorAll(':scope > option').length,
        groups: [...node.querySelectorAll('optgroup')].map(
          (group) => group.label
        )
      }));
    await dialog
      .locator('[name="bookingKind"]')
      .selectOption({ label: '初診' });
    // Only 請選擇 stands outside the months and the parts of the day.
    expect((await shape(day)).ungrouped).toBe(1);
    await day.selectOption({ index: 1 });
    const times = await shape(time);
    expect(times.ungrouped).toBe(1);
    expect(times.options).toBeGreaterThan(0);
    expect(times.options).toBeLessThanOrEqual(20);
    for (const group of times.groups)
      expect(['上午', '下午', '晚上']).toContain(group);
    const box = await dialog.boundingBox();
    expect(box!.height).toBeLessThanOrEqual(664 * 0.9 + 1);
    expect(box!.width).toBeLessThanOrEqual(390 - 32 + 1);
    // 關閉 shares the title row; the header stays a small part of the dialog.
    const header = dialog.locator('.cp-row').first();
    const close = await dialog
      .getByRole('button', { name: '關閉' })
      .boundingBox();
    const title = await dialog.locator('h2').boundingBox();
    expect(close!.y).toBeLessThan(title!.y + title!.height);
    expect((await header.boundingBox())!.height).toBeLessThanOrEqual(
      box!.height * 0.25
    );
    // 320 wide: the Google time sits under the title row, which stays within
    // a quarter of the dialog; date with weekday, the time range and 「（只列可約的）」
    // are each one unbroken block.
    await page.setViewportSize({ width: 320, height: 568 });
    const narrow = await dialog.boundingBox();
    expect((await header.boundingBox())!.height).toBeLessThanOrEqual(
      narrow!.height * 0.25
    );
    expect(
      await dialog.locator('.cp-when').evaluateAll((nodes) =>
        nodes.map((node) => {
          const range = document.createRange();
          range.selectNodeContents(node);
          return new Set(
            [...range.getClientRects()].map((rect) => Math.round(rect.top))
          ).size;
        })
      )
    ).toEqual([1, 1, 1]);
    await dialog.evaluate((node) => {
      node.scrollTop = node.scrollHeight;
    });
    await expect(dialog.getByRole('button', { name: '關閉' })).toBeInViewport();
  });

  // 負責人 2026-12-26：「日曆審核白卡加葉蔭」。葉蔭只在標題後面，往下淡掉。
  for (const [width, height] of [
    [390, 844],
    [1280, 800]
  ] as const)
    test(`the leaf shade sits behind the heading, spans the window and never widens the page (${width}px)`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height });
      await mockReview(page);
      await page.goto('/staff?calendarPilot=1');
      await expect(card(page, '忙碌：會議')).toBeVisible();
      const shade = () =>
        page.locator('.calendar-pilot-root').evaluate((node) => {
          const style = getComputedStyle(node, '::before');
          return {
            drawn: style.backgroundImage.includes('booking-band'),
            width: Math.round(parseFloat(style.width)),
            clicks: style.pointerEvents,
            layer: style.zIndex,
            spill: document.documentElement.scrollWidth - innerWidth
          };
        });
      await expect.poll(shade).toEqual({
        drawn: true,
        width: await page.evaluate(() => document.documentElement.clientWidth),
        clicks: 'none',
        layer: '-1',
        spill: 0
      });
      // 強制高對比時不畫裝飾。
      await page.emulateMedia({ forcedColors: 'active' });
      await expect
        .poll(() =>
          page
            .locator('.calendar-pilot-root')
            .evaluate((node) => getComputedStyle(node, '::before').display)
        )
        .toBe('none');
    });

  // 一個主題一支，手機與電腦分開：全部放在同一支，在 CI 的 WebKit 上會碰到 30 秒的上限。
  // 標題旁的更新時間在每個寬度壓到的葉子不同，所以四個寬度都量。
  for (const theme of ['light', 'warm', 'dark'])
    for (const widths of [
      [320, 390],
      [768, 1280]
    ])
      test(`the words over the leaf shade stay readable (${theme}, ${widths.join(' and ')}px)`, async ({
        page
      }) => {
        await mockReview(page);
        await page.goto('/staff?calendarPilot=1');
        await expect(card(page, '忙碌：會議')).toBeVisible();
        await page.evaluate(
          (name) => document.documentElement.setAttribute('data-theme', name),
          theme
        );
        for (const width of widths) {
          await page.setViewportSize({ width, height: 844 });
          const words = ['.cp-head h1', '.cp-head .sync-line', '.cp-lead'];
          const seen = words.map((one) => page.locator(one));
          for (const one of seen) await expect(one).toBeVisible();
          // 等畫面停好只量一次：每量一次要截一張圖，慢的機器上一次就會超過 poll 的五秒。
          await settle(page);
          const ratios = await paintedContrasts(page, seen);
          for (const [index, one] of words.entries())
            expect(
              ratios[index],
              `${theme} ${width} ${one}`
            ).toBeGreaterThanOrEqual(4.5);
        }
      });

  // 負責人 2026-12-26：卡片用白卡；兩個日期選一個的那兩顆大按鍵用淡彩，只有一個時間的
  // 維持白底；「不要用單色，用漸層」。和主要動作同一個淡彩，是哪一種寫在標題裡。
  // 一個主題一支：三個主題放在同一支，在 CI 的 WebKit 上要 19 到 30 秒以上，會碰到 30 秒的上限。
  for (const theme of ['light', 'warm', 'dark'])
    test(`cards are white and only the time choices wear the pastel gradient (${theme})`, async ({
      page
    }) => {
      const state = await mockReview(page);
      // 找不到是哪位客人的事件有主要按鈕「在 Google 日曆打開」；看不懂的事件沒有。
      state.candidates.push({
        ...REVIEW_BASE,
        candidateId: 'cand_inv_011',
        kind: 'unmatched',
        status: 'unmatched',
        displayLabel: '未對應事件',
        startsAt: null,
        endsAt: null,
        before: null
      });
      await page.goto('/staff?calendarPilot=1');
      await expect(
        page.locator('[data-candidate-id="cand_inv_011"] .cp-button-primary')
      ).toHaveText('在 Google 日曆打開');
      // 換主題時顏色會慢慢變：關掉，量到的才是最後的顏色。
      await page.evaluate(() => {
        const still = new CSSStyleSheet();
        still.replaceSync('*, *::before { transition: none !important; }');
        document.adoptedStyleSheets = [...document.adoptedStyleSheets, still];
      });
      await page.evaluate(
        (name) => document.documentElement.setAttribute('data-theme', name),
        theme
      );
      const report = () =>
        page.evaluate(() => {
          const pen = document
            .createElement('canvas')
            .getContext('2d', { willReadFrequently: true })!;
          // 經過畫布：color-mix 算出來的 color(srgb …) 也能換成 0–255。同一個顏色只畫一次，
          // 不然整份清單在慢的機器上要好幾秒。
          const known = new Map<string, number>();
          const luminance = (colour: string) => {
            const seen = known.get(colour);
            if (seen !== undefined) return seen;
            pen.fillStyle = colour;
            pen.fillRect(0, 0, 1, 1);
            const [r = 0, g = 0, b = 0] = [
              ...pen.getImageData(0, 0, 1, 1).data
            ].map((raw) => {
              const v = raw / 255;
              return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
            });
            const value = 0.2126 * r + 0.7152 * g + 0.0722 * b;
            known.set(colour, value);
            return value;
          };
          const contrast = (a: string, b: string) => {
            const [x, y] = [luminance(a), luminance(b)];
            return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
          };
          const token = (name: string) => {
            const probe = document.createElement('i');
            probe.style.background = `var(--${name})`;
            document.body.append(probe);
            const painted = getComputedStyle(probe).backgroundColor;
            probe.remove();
            return painted;
          };
          const sample = document.createElement('i');
          sample.style.background = 'var(--action-face)';
          document.body.append(sample);
          const pastel = getComputedStyle(sample).backgroundImage;
          sample.remove();
          const wrongTint: string[] = [];
          const faint: string[] = [];
          const groups = new Set<string>();
          const choices = new Set<string>();
          for (const card of document.querySelectorAll<HTMLElement>(
            '[data-candidates] > [data-candidate-group]'
          )) {
            const group = card.dataset['candidateGroup'] ?? '';
            groups.add(group);
            const white = token('surface');
            if (getComputedStyle(card).backgroundColor !== white)
              wrongTint.push(`${group} 卡片`);
            for (const side of card.querySelectorAll('.cp-side')) {
              const { backgroundColor: face, backgroundImage } =
                getComputedStyle(side);
              if (side.matches('button')) {
                choices.add(group);
                // 漸層字多一層只畫在字上的背景，排在底的前面。
                if (!backgroundImage.endsWith(pastel))
                  wrongTint.push(`${group} 按鍵`);
              } else if (face !== white && face !== 'rgba(0, 0, 0, 0)')
                wrongTint.push(`${group} 時間`);
            }
            for (const node of card.querySelectorAll<HTMLElement>('*')) {
              const style = getComputedStyle(node);
              const worst = (colour: string) => contrast(colour, white);
              // 按鈕有自己的底色：主要按鈕的底是淡彩，靠框看出形狀。
              if (node.matches('.cp-button-primary')) {
                if (worst(style.borderTopColor) < 3)
                  faint.push(`${group} 按鈕框 ${worst(style.borderTopColor)}`);
              }
              if (node.closest('.cp-button') !== null) continue;
              const wrote = [...node.childNodes].some(
                (child) =>
                  child.nodeType === Node.TEXT_NODE &&
                  child.textContent?.trim() !== ''
              );
              if (wrote && worst(style.color) < 4.5)
                faint.push(
                  `${group} ${node.textContent} ${worst(style.color)}`
                );
            }
          }
          return {
            wrongTint,
            faint,
            groups: [...groups].sort(),
            choices: choices.has('appointment'),
            // 頁面底色和白卡片分得開。
            paper:
              getComputedStyle(document.querySelector('.calendar-pilot-root')!)
                .backgroundColor !== token('surface')
          };
        });
      // 換主題後顏色要過幾個畫格才定下來，所以量到穩定為止。
      await expect.poll(report, { message: theme }).toEqual({
        wrongTint: [],
        faint: [],
        groups: ['appointment', 'busy', 'look'],
        choices: true,
        paper: true
      });
      // 漸層上的字：照畫面上真的顏色量。
      const choice = card(page, '測試患者 17 初診 止鼾')
        .locator('button.cp-side')
        .last();
      await choice.scrollIntoViewIfNeeded();
      const words = await choice.locator('.cp-when, span:last-child').all();
      for (const one of words) await expect(one).toBeVisible();
      await settle(page);
      for (const ratio of await paintedContrasts(page, words))
        expect(ratio, theme).toBeGreaterThanOrEqual(4.5);
    });

  test('on the maintainer page, occupied times that cannot be read are not called none, and no time is offered', async ({
    page
  }) => {
    await asMaintainer(page);
    await mockReview(page, { role: 'system_admin' });
    await page.route('**/v1/calendar/availability*', (route) =>
      route.fulfill({ status: 503, json: {} })
    );
    await page.goto(MAINTAINER_URL);
    await expect(page.locator('[data-availability]')).toHaveText(
      '現在讀不到已占用的時段，請稍後重新整理頁面。'
    );
    await expect(
      page.locator('[data-appointment-form] [data-slot-day]')
    ).toBeDisabled();
  });

  for (const width of [1280, 390])
    test(`維護者頁：等建立的結果時整頁重畫過，沒成功的原因寫在現在看得到的表單下面（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await asMaintainer(page);
      const state = await mockReview(page, {
        role: 'system_admin',
        appointments: [
          {
            appointmentId: 'apt_synthetic_020',
            patientCode: 'A17',
            bookingKind: 'initial',
            serviceId: 'service_snoring',
            ...slot(20, 2),
            status: 'confirmed',
            version: 0
          }
        ]
      });
      const asked = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      await page.route(
        '**/v1/calendar/synthetic-appointments',
        async (route) => {
          if (route.request().method() !== 'POST') return route.fallback();
          asked.resolve();
          await released.promise;
          return route.fulfill({
            status: 409,
            json: {
              error: {
                code: 'CONFLICT',
                message: '這個時段剛被約走了，請選別的時段。'
              }
            }
          });
        }
      );
      await page.goto(MAINTAINER_URL);
      const form = page.locator('[data-appointment-form]');
      const old = await form.elementHandle();
      await form.getByRole('button').click();
      await asked.promise;
      // 等的時候取消另一筆：整頁重畫，剛才那張表單換成新的。
      await page.getByRole('button', { name: '取消預約' }).click();
      await page.getByRole('button', { name: '確認取消預約' }).click();
      await expect.poll(() => state.decisions).toHaveLength(1);
      await expect
        .poll(() => old.evaluate((node) => node.isConnected))
        .toBe(false);
      await expect(form).toBeVisible();
      released.resolve();
      await expect(form.getByRole('alert')).toContainText('剛被約走');
      await expect(form.getByRole('button')).toBeEnabled();
    });

  test('on the maintainer page, rescheduling picks a day, then a listed time; a booking and a busy block differ in colour', async ({
    page
  }) => {
    const reschedules: unknown[] = [];
    await asMaintainer(page);
    await mockReview(page, {
      role: 'system_admin',
      availabilityBlocks: [
        {
          kind: 'busy',
          bookingKind: null,
          displayLabel: '忙碌：會議',
          ...slot(21, 4)
        }
      ],
      appointments: [
        {
          appointmentId: 'apt_synthetic_020',
          patientCode: 'A17',
          bookingKind: 'initial',
          serviceId: 'service_snoring',
          ...slot(20, 2),
          status: 'confirmed',
          version: 0
        }
      ]
    });
    // Registered after mockReview so it takes precedence over the catch-all.
    await page.route(
      '**/v1/calendar/synthetic-appointments/*/reschedule',
      async (route) => {
        reschedules.push(route.request().postDataJSON());
        await route.fulfill({ json: { appointment: {}, projection: null } });
      }
    );
    await page.goto(MAINTAINER_URL);
    const appointment = page.locator('[data-appointments] > li').first();
    await appointment.getByRole('button', { name: '改期' }).click();
    const day = appointment.getByLabel('新的日期');
    const time = appointment.getByLabel('新的時段');
    await expect(day).toBeFocused();
    await expect(appointment.locator('input')).toHaveCount(0);
    expect(
      await time.evaluate((node) => ({
        ungrouped: node.querySelectorAll(':scope > option').length,
        groups: [...node.querySelectorAll('optgroup')].every((group) =>
          ['上午', '下午', '晚上'].includes(group.label)
        )
      }))
    ).toEqual({ ungrouped: 0, groups: true });
    const chosen = await time.inputValue();
    await appointment.getByRole('button', { name: '確認改期' }).click();
    await expect.poll(() => reschedules).toHaveLength(1);
    expect(reschedules[0]).toMatchObject({
      startsAt: chosen,
      expectedVersion: 0
    });
    // Colour edges: a confirmed booking is green, a busy block grey.
    const edge = (locator: typeof appointment) =>
      locator.evaluate((node) => getComputedStyle(node).borderInlineStartColor);
    expect(
      await edge(page.locator('[data-appointments] > li').first())
    ).not.toBe(
      await edge(page.locator('[data-availability] > li[data-kind="busy"]'))
    );
  });

  test('doubleText hands the page over only once nothing moves any more', async ({
    page
  }) => {
    await page.setViewportSize({ width: 320, height: 812 });
    await mockReview(page);
    await page.goto('/staff?calendarPilot=1');
    await expect(card(page, '測試患者 17 初診 止鼾')).toBeVisible();
    // With transitions on, a nested element starts only after its parent. On a
    // busy WebKit runner the buttons were still growing while they were clicked
    // (#946, #964). Reduced motion now switches transitions off, so turn them
    // back on for every property, slow enough to be caught every time.
    await page.evaluate(() => {
      const slow = new CSSStyleSheet();
      slow.replaceSync('* { transition: all 600ms !important }');
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, slow];
      // The styles inside a closed <details> are worked out only when something
      // reads them. Reading before and after, as a Playwright trace does, starts
      // the transitions that were left over there.
      for (const node of document.querySelectorAll('*'))
        void getComputedStyle(node).fontSize;
    });
    const sheets = () =>
      page.evaluate(() => document.adoptedStyleSheets.length);
    const before = await sheets();
    await doubleText(page);
    // The sheet that switched transitions off is gone again.
    expect(await sheets()).toBe(before);
    expect(
      await page.evaluate(() => {
        for (const node of document.querySelectorAll('*'))
          void getComputedStyle(node).fontSize;
        return document
          .getAnimations()
          .filter((animation) => animation instanceof CSSTransition).length;
      })
    ).toBe(0);
  });

  test('at 200% text on a phone nothing leaves its card and 更多, where 登出 is, stays on screen', async ({
    page
  }) => {
    for (const width of [320, 375]) {
      await page.setViewportSize({ width, height: 812 });
      await mockReview(page);
      await page.goto('/staff?calendarPilot=1');
      await expect(card(page, '測試患者 17 初診 止鼾')).toBeVisible();
      await doubleText(page);
      const logout = await page
        .locator('#workspace-navigation')
        .getByRole('link', { name: '更多' })
        .boundingBox();
      expect(logout!.x + logout!.width).toBeLessThanOrEqual(width);
      expect(logout!.y + logout!.height).toBeLessThanOrEqual(812);
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth
        )
      ).toBeLessThanOrEqual(0);
      expect(await page.evaluate(cardOverflowProbe)).toEqual([]);
      // Dates, times and bracketed labels split only between their pieces.
      expect(await page.evaluate(splitTextProbe)).toEqual([]);
      // Side padding no longer doubles with the text (was about 150px at 320).
      expect(
        await card(page, '忙碌：會議')
          .locator('.cp-row > div')
          .first()
          .evaluate((node) => node.getBoundingClientRect().width)
      ).toBeGreaterThanOrEqual(width === 320 ? 220 : 260);
      // A long result message wraps inside the status line.
      await page.getByRole('button', { name: '重新整理資料' }).click();
      await expect(page.getByRole('status')).toHaveText('已讀取最新的清單。');
      expect(
        await page.evaluate(() => {
          const line = document.querySelector('[data-status-line]')!;
          const box = line.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(line);
          const text = range.getBoundingClientRect();
          return {
            page:
              document.documentElement.scrollWidth -
              document.documentElement.clientWidth,
            text: Math.max(
              0,
              Math.round(text.right - box.right),
              Math.round(box.left - text.left)
            )
          };
        })
      ).toEqual({ page: 0, text: 0 });
    }
  });

  // 日曆審核改版：一張卡的標題、時間與兩顆按鈕在一個畫面內看完；每一段文字的框
  // （不只整頁寬度）都留在卡片裡；忙碌卡片說的是現行行為，不是舊的「還沒接到」。
  test('a busy card says customers cannot book the time, and every text box stays inside its card at 390 and at 320 with 200% text', async ({
    page
  }) => {
    const textOutside = () =>
      [...document.querySelectorAll('[data-candidates] > li')]
        .filter((item) => (item as HTMLElement).offsetParent !== null)
        .flatMap((item) => {
          const box = item.getBoundingClientRect();
          const walker = document.createTreeWalker(item, NodeFilter.SHOW_TEXT);
          const outside: string[] = [];
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            if (!node.textContent?.trim()) continue;
            // Screen-reader-only labels are clipped away, not drawn.
            if (node.parentElement?.closest('.cp-sr')) continue;
            const range = document.createRange();
            range.selectNodeContents(node);
            for (const rect of range.getClientRects())
              if (
                rect.width > 0 &&
                (rect.left < box.left - 0.5 || rect.right > box.right + 0.5)
              )
                outside.push(node.textContent.trim());
          }
          return outside;
        });
    for (const [width, big] of [
      [390, false],
      [320, true]
    ] as const) {
      await page.setViewportSize({ width, height: 844 });
      await mockReview(page);
      await page.goto('/staff?calendarPilot=1');
      const busy = card(page, '忙碌：教育訓練');
      await expect(busy).toBeVisible();
      await expect(busy).toContainText('新增後，客人約不到這一天的這段時間。');
      await expect(page.locator('[data-candidates]')).not.toContainText(
        '還沒接到'
      );
      if (big) await doubleText(page);
      expect(await page.evaluate(textOutside)).toEqual([]);
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth
        )
      ).toBeLessThanOrEqual(0);
      if (big) continue;
      // Title, the time and both buttons of one card share one screen.
      // Centred: engines differ on which edge "if needed" aligns.
      await busy.evaluate((item) => item.scrollIntoView({ block: 'center' }));
      const box = await busy.boundingBox();
      expect(box!.y).toBeGreaterThanOrEqual(0);
      expect(box!.y + box!.height).toBeLessThanOrEqual(844);
      for (const button of await busy.getByRole('button').all())
        expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
  });

  // PHONE-GATE cells for this page (#678): every control at least 44px, no
  // text under 14px (16px on the sign-in and load-error pages, all task text),
  // no button label folded onto a second line and every control drawn with an
  // edge, fill or underline (the sync summary too), in the dialogs as well.
  for (const width of [320, 390, 600, 1024])
    test(`sign-in, load error, list and dialogs keep 44px targets, readable text and one-line buttons at ${width}px`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 844 });
      let signedIn = false;
      let listFails = false;
      await mockReview(page, {
        candidatesGet: async (_count, route) => {
          if (!listFails) return false;
          await route.fulfill({
            status: 503,
            json: { error: { code: 'SERVICE_UNAVAILABLE' } }
          });
          return true;
        }
      });
      // Registered last, so it answers before the signed-in mock.
      await page.route('**/v1/calendar-session/me', async (route) => {
        if (signedIn) await route.fallback();
        else
          await route.fulfill({
            status: 401,
            json: { error: { code: 'AUTHENTICATION_REQUIRED' } }
          });
      });
      const check = async (where: string, minText: number) =>
        expect(await page.evaluate(phoneCellProbe, minText), where).toEqual({
          target44: [],
          smallText: [],
          foldedButtons: [],
          shapeless: []
        });

      await page.goto('/staff?calendarPilot=1');
      await expect(
        page.getByRole('heading', { name: '日曆審核登入' })
      ).toBeVisible({ timeout: 15_000 });
      await check('sign-in', 16);

      signedIn = true;
      listFails = true;
      await page.goto('/staff?calendarPilot=1');
      await expect(
        page.getByRole('button', { name: '重新讀取' })
      ).toBeVisible();
      await check('load error', 16);

      listFails = false;
      await page.getByRole('button', { name: '重新讀取' }).click();
      await expect(card(page, '測試患者 17 初診 止鼾')).toBeVisible();
      await check('list', 14);
      // 手機頁首也寫這是哪一頁；電腦仍和登出同一列，手機的登出在底部選單的「更多」。
      const brand = page.locator('.cp-brand');
      await expect(brand.getByText('日曆審核', { exact: true })).toBeVisible();
      const middle = async (part: ReturnType<typeof page.locator>) => {
        const box = (await part.boundingBox())!;
        return box.y + box.height / 2;
      };
      if (width > 768)
        expect(
          Math.abs(
            (await middle(brand)) -
              (await middle(page.getByRole('button', { name: '登出' })))
          )
        ).toBeLessThanOrEqual(8);
      else {
        await expect(page.getByRole('button', { name: '登出' })).toBeHidden();
        await expect(
          page
            .locator('#workspace-navigation')
            .getByRole('link', { name: '更多' })
        ).toBeInViewport({ ratio: 1 });
      }

      await card(page, '測試患者 17 初診 止鼾')
        .getByRole('button', { name: '保留診所的時間' })
        .click();
      await expect(
        page.getByRole('dialog', { name: '保留診所的時間？' })
      ).toBeVisible();
      await check('decision confirm', 14);
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);

      await card(page, '忙碌：會議')
        .getByRole('button', { name: '新增忙碌時段', exact: true })
        .click();
      await confirmBusy(page);
      await expect(page.getByRole('status')).toHaveText(
        '已新增忙碌時段 9月4日（三）09:00–09:30。'
      );
      // 日期、時間和句號是一整塊，不拆成兩行；放大字時句號不會自己一行。
      const when = page.getByRole('status').locator('.cp-when');
      await expect(when).toHaveText('9月4日（三）09:00–09:30。');
      expect(
        await when.evaluate(
          (node) =>
            node.getBoundingClientRect().height <
            1.5 * parseFloat(getComputedStyle(node).lineHeight)
        )
      ).toBe(true);
      await check('result message', 14);
    });
});

// MAINTAINER-ROLE-2026-12-15: Calendar sources and the synthetic appointment
// tools moved off the review page onto a maintainer-only page.
test.describe('CAL-PILOT maintainer page (MAINTAINER-ROLE-2026-12-15)', () => {
  test.beforeEach(async ({ page }) => {
    await suppressDailyNotice(page);
    await page.addInitScript((role) => {
      if (sessionStorage.getItem('calPilotCsrf') === null)
        sessionStorage.setItem('calPilotCsrf', 'csrf_test_token');
      sessionStorage.setItem('calPilotRole', role);
    }, calendarBookingRole);
  });

  const MOVED = ['日曆來源', '建立合成預約', '合成預約', '已核准的時段'];

  test('a reviewer sees no maintainer link and none of the moved tools, and sends no maintainer request', async ({
    page
  }) => {
    const state = await mockReview(page);
    await page.goto('/staff?calendarPilot=1');
    await expect(
      page.getByRole('heading', { name: '待確認的 Google 日曆變更' })
    ).toBeVisible();
    for (const name of MOVED)
      await expect(
        page.getByRole('heading', { name, exact: true })
      ).toHaveCount(0);
    await expect(page.getByRole('link', { name: '維護者工具' })).toHaveCount(0);
    expect(state.maintainerRequests).toEqual([]);
  });

  test('the maintainer opens the tools from the review page by a plain link and can go back', async ({
    page
  }) => {
    await asMaintainer(page);
    const state = await mockReview(page, { role: 'system_admin' });
    await page.goto('/staff?calendarPilot=1');
    await expect(
      page.getByRole('heading', { name: '待確認的 Google 日曆變更' })
    ).toBeVisible();
    // The review page itself reads none of the maintainer tools.
    expect(state.maintainerRequests).toEqual([]);
    await expect(
      page.getByRole('link', { name: '維護者工具' })
    ).toHaveAttribute('href', '/staff?calendarPilot=1&view=maintainer');
    await page.getByRole('link', { name: '維護者工具' }).click();
    await expect(page).toHaveURL(/view=maintainer/);
    await expect(
      page.getByRole('heading', { level: 1, name: '維護者工具' })
    ).toBeVisible();
    await page.goBack();
    await expect(
      page.getByRole('heading', { name: '待確認的 Google 日曆變更' })
    ).toBeVisible();
  });

  test('the maintainer page holds the three moved blocks, one primary button and the no-real-data notice', async ({
    page
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await asMaintainer(page);
    const state = await mockReview(page, { role: 'system_admin' });
    await page.goto('/staff?calendarPilot=1&view=maintainer');
    await expect(
      page.getByRole('heading', { level: 1, name: '維護者工具' })
    ).toBeVisible();
    await expect(page).toHaveTitle('維護者工具｜一森渼診所');
    for (const name of MOVED)
      await expect(
        page.getByRole('heading', { name, exact: true })
      ).toBeVisible();
    await expect(page.getByText('不得輸入真實資料')).toBeVisible();
    await expect(page.locator('[data-candidates]')).toHaveCount(0);
    await expect(
      page.getByRole('link', { name: '回到日曆審核' })
    ).toHaveAttribute('href', '/staff?calendarPilot=1');
    await expect(
      page.locator('.calendar-pilot-root .cp-button-primary')
    ).toHaveText(['建立並同步到 Google 日曆']);
    // The calendar sources card is as tall as its content, not the list.
    const sources = page
      .locator('section')
      .filter({ has: page.locator('[data-sources]') });
    expect((await sources.boundingBox())!.height).toBeLessThan(300);
    // Reads only what this page shows: no review list.
    expect(state.candidateReads).toBe(0);
    expect(state.maintainerRequests).toContain('GET /v1/calendar/sources');
  });

  test('creating a synthetic appointment sends one idempotency key and a closed field set', async ({
    page
  }) => {
    let created: Record<string, unknown> | undefined;
    // Only evening slots are left today: one option group, which WebKit used
    // to treat as an unanswered required field.
    await page.clock.setFixedTime(new Date('2026-12-17T17:35:00+08:00'));
    await asMaintainer(page);
    await mockReview(page, { role: 'system_admin' });
    // Registered after mockReview so it takes precedence over the catch-all.
    await page.route('**/v1/calendar/synthetic-appointments', async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback();
        return;
      }
      created = route.request().postDataJSON() as Record<string, unknown>;
      await route.fulfill({ json: { appointment: {}, projection: null } });
    });
    await page.goto('/staff?calendarPilot=1&view=maintainer');
    await page
      .getByRole('button', { name: '建立並同步到 Google 日曆' })
      .click();
    await expect.poll(() => created).toBeDefined();
    expect(created).toMatchObject({
      patientCode: 'A17',
      bookingKind: 'initial',
      serviceId: 'service_snoring',
      startsAt: '2026-12-17T10:00:00.000Z',
      expectedVersion: 0
    });
    expect(created?.idempotencyKey).toMatch(/^appointment_[0-9a-f]{32}$/);
    expect(Object.keys(created ?? {}).sort()).toEqual([
      'bookingKind',
      'expectedVersion',
      'idempotencyKey',
      'patientCode',
      'serviceId',
      'startsAt'
    ]);
  });

  test('a reviewer who opens the maintainer address gets a notice and a way back, and nothing is requested', async ({
    page
  }) => {
    const state = await mockReview(page);
    await page.goto('/staff?calendarPilot=1&view=maintainer');
    await expect(page.getByText('這一頁只有維護者可以使用。')).toBeVisible();
    await expect(page).toHaveTitle('維護者工具｜一森渼診所');
    expect(state.maintainerRequests).toEqual([]);
    expect(state.statusReads).toBe(0);
    expect(state.candidateReads).toBe(0);
    for (const name of MOVED)
      await expect(
        page.getByRole('heading', { name, exact: true })
      ).toHaveCount(0);
    await page.getByRole('link', { name: '回到日曆審核' }).click();
    await expect(
      page.getByRole('heading', { name: '待確認的 Google 日曆變更' })
    ).toBeVisible();
  });

  test('a 403 from the maintainer tools shows the same notice instead of signing out', async ({
    page
  }) => {
    await asMaintainer(page);
    await mockReview(page, { role: 'system_admin' });
    await page.route('**/v1/calendar/sources', (route) =>
      route.fulfill(MAINTAINER_ONLY_DENIAL)
    );
    await page.goto('/staff?calendarPilot=1&view=maintainer');
    await expect(page.getByText('這一頁只有維護者可以使用。')).toBeVisible();
    await expect(
      page.getByRole('link', { name: '回到日曆審核' })
    ).toBeVisible();
    await expect(page.getByRole('button', { name: '登出' })).toBeVisible();
  });
});

// Where the focused control sits after a decision: whole inside the
// viewport, not under the status line, and the top bar not under it either.
const focusPlacementProbe = () => {
  const box = (selector: string) =>
    document.querySelector(selector)!.getBoundingClientRect();
  const focused = document.activeElement!.getBoundingClientRect();
  const line = box('[data-status-line]');
  const topbar = box('.cp-topbar');
  const overlap = (a: DOMRect, b: DOMRect) =>
    a.left < b.right &&
    b.left < a.right &&
    a.top < b.bottom &&
    b.top < a.bottom;
  return {
    whole: focused.top >= -0.5 && focused.bottom <= window.innerHeight + 0.5,
    underStatus: overlap(focused, line),
    topbarUnderStatus: overlap(topbar, line)
  };
};

// Every M/D, HH:MM and （…） on the page sits on one line: a Range per match,
// counted by distinct line tops (hidden text has no rects).
const splitTextProbe = () => {
  const root = document.querySelector('.calendar-pilot-root')!;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const split: string[] = [];
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if (node.parentElement?.closest('select') !== null) continue;
    for (const match of (node.textContent ?? '').matchAll(
      /\d{1,2}\/\d{1,2}|\d{2}:\d{2}|（[^）]*）/g
    )) {
      const range = document.createRange();
      range.setStart(node, match.index ?? 0);
      range.setEnd(node, (match.index ?? 0) + match[0].length);
      const tops = new Set(
        [...range.getClientRects()].map((rect) => Math.round(rect.top))
      );
      if (tops.size > 1) split.push(match[0]);
    }
  }
  return split;
};

// The PHONE-GATE readability cells (tests/e2e/support/phone-matrix.ts on
// #678), measured inside the review page only.
const phoneCellProbe = (minText: number) => {
  const root = document.querySelector('.calendar-pilot-root')!;
  const shown = (node: Element) => {
    const rect = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return (
      rect.width >= 2 &&
      rect.height >= 2 &&
      style.visibility !== 'hidden' &&
      Number(style.opacity) !== 0
    );
  };
  const lines = (node: Node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    return new Set(
      [...range.getClientRects()].map((rect) => Math.round(rect.top))
    ).size;
  };
  // The label and the resulting time under it are one line each.
  const pieces = (control: Element) =>
    [...control.childNodes].flatMap((part) => {
      const spans =
        part instanceof Element ? [...part.querySelectorAll('.cp-when')] : [];
      return spans.length > 0 ? spans : [part];
    });
  const controls = [
    ...root.querySelectorAll<HTMLElement>(
      'a[href], button, input:not([type="hidden"]), select, summary'
    )
  ].filter(shown);
  const smallText = new Set<string>();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const host = node.parentElement;
    if (host === null || (node.textContent ?? '').trim() === '') continue;
    if (host.closest('select') !== null || !shown(host)) continue;
    const size = parseFloat(getComputedStyle(host).fontSize);
    if (size < minText)
      smallText.add(
        `${size}px ${(node.textContent ?? '').trim().slice(0, 12)}`
      );
  }
  return {
    target44: controls
      .filter((control) => {
        const box = control.getBoundingClientRect();
        return Math.min(box.width, box.height) < 44;
      })
      .map((control) => control.textContent?.trim().slice(0, 12) ?? ''),
    smallText: [...smallText],
    foldedButtons: controls
      .filter(
        (control) =>
          control.tagName === 'BUTTON' &&
          pieces(control).some((part) => lines(part) > 1)
      )
      .map((control) => control.textContent?.trim() ?? ''),
    shapeless: controls
      .filter((control) => {
        const style = getComputedStyle(control);
        const painted = (color: string) =>
          color !== 'transparent' && !/rgba\(.*,\s*0\)$/.test(color);
        return !(
          (parseFloat(style.borderTopWidth) > 0 &&
            painted(style.borderTopColor)) ||
          painted(style.backgroundColor) ||
          style.textDecorationLine.includes('underline') ||
          control instanceof HTMLInputElement
        );
      })
      .map((control) => control.textContent?.trim().slice(0, 12) ?? '')
  };
};

const UNSENT = {
  items: [
    {
      appointmentId: 'apt_opaque_a',
      patientName: '林小安',
      startsAt: '2030-09-04T01:00:00.000Z',
      action: 'update',
      lastAttemptAt: '2030-09-01T02:05:00.000Z'
    },
    {
      appointmentId: 'apt_opaque_b',
      action: 'remove',
      lastAttemptAt: '2030-09-01T03:10:00.000Z'
    }
  ],
  truncated: true
};

test.describe('CAL-PILOT unsent calendar changes', () => {
  test.beforeEach(async ({ page }) => {
    await suppressDailyNotice(page);
    await page.addInitScript(() => {
      sessionStorage.setItem('calPilotCsrf', 'csrf_test_token');
      sessionStorage.setItem('calPilotRole', 'manager');
    });
  });

  // 角色的名字不從中間拆成兩行，看得出是找誰。
  for (const [width, percent] of [
    [320, 100],
    [390, 100],
    [320, 200],
    [390, 200]
  ] as const)
    test(`「維護者」不拆成兩行（${width}px，文字 ${percent}%）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await mockReview(page, {
        role: 'manager',
        // 同步停了、清單又沒列完：兩句都會請人找維護者。
        statusGet: async (_count, route) => {
          await route.fulfill({
            json: {
              health: 'healthy',
              activeSource: null,
              lastSuccessfulSyncAt: '2020-01-01T00:00:00.000Z',
              nextScheduledSyncAt: null,
              pendingCandidateCount: 11,
              conflictCount: 0,
              expiresAt: '2030-09-30T00:00:00.000Z'
            }
          });
          return true;
        },
        deliveryFailures: async (_count, route) => {
          await route.fulfill({ json: UNSENT });
          return true;
        }
      });
      await page.goto('/staff?calendarPilot=1');
      await expect(page.locator('[data-undelivered]')).toBeVisible();
      if (percent > 100) await doubleText(page, percent);
      const said = page.locator('.cp-shell p').filter({ hasText: '維護者' });
      await expect(said).toHaveCount(4);
      expect(await splitWords(said, ['維護者', '主管'])).toEqual([]);
    });

  test('a manager sees who, when, what and the last try, without any button', async ({
    page
  }) => {
    const urls: string[] = [];
    page.on('request', (request) => urls.push(request.url()));
    await mockReview(page, {
      role: 'manager',
      deliveryFailures: async (_count, route) => {
        await route.fulfill({ json: UNSENT });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    const section = page.locator('[data-undelivered]');
    await expect(section).toBeVisible();
    await expect(
      section.getByRole('heading', { name: '還沒送到 Google 日曆的預約' })
    ).toBeVisible();
    await expect(section).toContainText(
      '診所的預約是對的，日曆上的不一樣。一直都在的話，請通知維護者。'
    );
    await expect(section.locator('li')).toHaveText([
      '林小安・9月4日（三）09:00要更新，最後一次試是 9月1日（日）10:05',
      '已刪除或封存的客人・時間已經查不到要移除，最後一次試是 9月1日（日）11:10'
    ]);
    await expect(section).toContainText('還有其他筆沒有列出來，請通知維護者。');
    expect(await loosePieces(section)).toEqual([]);
    await expect(section.getByRole('button')).toHaveCount(0);
    // It sits above the list (the chosen sample), and is drawn together with it,
    // so it never pushes a card away from under a finger.
    const chips = await page.locator('[data-candidate-filter]').boundingBox();
    const unsent = await section.boundingBox();
    expect(unsent!.y + unsent!.height).toBeLessThanOrEqual(chips!.y);
    // At 320 with 200% text every line stays inside the block.
    await page.setViewportSize({ width: 320, height: 568 });
    await doubleText(page);
    expect(
      await section.evaluate((block) => {
        const edge = block.getBoundingClientRect();
        const outside: string[] = [];
        const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          const range = document.createRange();
          range.selectNodeContents(walker.currentNode);
          for (const box of range.getClientRects())
            if (box.right > edge.right || box.left < edge.left)
              outside.push(walker.currentNode.textContent ?? '');
        }
        return outside;
      })
    ).toEqual([]);
    // The name goes nowhere but the text: not a URL, not an attribute.
    expect(urls.filter((url) => url.includes('林小安'))).toEqual([]);
    expect(urls.filter((url) => url.includes('%E6%9E%97'))).toEqual([]);
    await expect(page.locator('[title*="林小安"]')).toHaveCount(0);
  });

  test('only two rows are open; the rest wait behind one line', async ({
    page
  }) => {
    const items = Array.from({ length: 5 }, (_, index) => ({
      ...UNSENT.items[0],
      appointmentId: `apt_unsent_${index}`
    }));
    await mockReview(page, {
      role: 'manager',
      deliveryFailures: async (_count, route) => {
        await route.fulfill({ json: { items, truncated: false } });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    const rows = page.locator('[data-undelivered] li');
    await expect(rows.filter({ visible: true })).toHaveCount(2);
    await page.getByText('看其他 3 筆').click();
    await expect(rows.filter({ visible: true })).toHaveCount(5);
  });

  test('a broken or stuck answer costs only its own block', async ({
    page
  }) => {
    const state = await mockReview(page, {
      role: 'manager',
      deliveryFailures: async (count, route) => {
        // 200 with something that is not the list, then no answer at all.
        if (count === 1)
          await route.fulfill({
            contentType: 'text/html',
            body: '<p>proxy</p>'
          });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    const unread = page.getByText('還沒送到 Google 日曆的預約目前讀不到。');
    await expect(unread).toBeVisible();
    const cards = page.locator('[data-candidates] > li[data-candidate-id]');
    await expect(cards).toHaveCount(9);
    // A decision redraws from the answer already in hand, without asking again.
    await page
      .getByRole('button', { name: '新增忙碌時段', exact: true })
      .first()
      .click();
    await confirmBusy(page);
    await expect(cards).toHaveCount(8);
    await expect(unread).toBeVisible();
    expect(state.deliveryReads).toBe(1);
    await page.getByRole('button', { name: '重新整理資料' }).click();
    await expect(page.locator('[data-status-line]')).toContainText(
      '已讀取最新的清單。'
    );
    expect(state.deliveryReads).toBe(2);
  });

  test('a slow reread never draws over the logout lock or a later decision', async ({
    page
  }) => {
    const held: import('@playwright/test').Route[] = [];
    const state = await mockReview(page, {
      role: 'manager',
      deliveryFailures: (count, route) => {
        if (count > 1) held.push(route);
        return Promise.resolve(count > 1);
      },
      deleteSession: async (_count, route) => {
        await route.fulfill({ status: 503, json: {} });
        return true;
      }
    });
    const answer = () =>
      held.pop()!.fulfill({ json: { items: [], truncated: false } });
    await page.goto('/staff?calendarPilot=1');
    const cards = page.locator('[data-candidates] > li[data-candidate-id]');
    await expect(cards).toHaveCount(9);
    await page.getByRole('button', { name: '重新整理資料' }).click();
    await expect.poll(() => state.deliveryReads).toBe(2);
    await page
      .getByRole('button', { name: '新增忙碌時段', exact: true })
      .first()
      .click();
    await confirmBusy(page);
    await expect(cards).toHaveCount(8);
    const result = page.locator('[data-status-line]');
    await expect(result).toContainText('已新增忙碌時段');
    await answer();
    await page.waitForTimeout(300);
    await expect(cards).toHaveCount(8);
    await expect(result).toContainText('已新增忙碌時段');

    await page.getByRole('button', { name: '重新整理資料' }).click();
    await expect.poll(() => state.deliveryReads).toBe(3);
    await page.getByRole('button', { name: '登出' }).click();
    await expect(page.getByRole('button', { name: '重試登出' })).toBeVisible();
    await answer();
    await page.waitForTimeout(300);
    await expect(page.getByRole('button', { name: '重試登出' })).toBeVisible();
    await expect(cards).toHaveCount(0);
  });

  test('a decision still on its way never draws over the logout lock', async ({
    page
  }) => {
    let send: (() => void) | undefined;
    await mockReview(page, {
      role: 'manager',
      decide: async () => {
        await new Promise<void>((resolve) => {
          send = resolve;
        });
        return false;
      },
      deleteSession: async (_count, route) => {
        await route.fulfill({ status: 503, json: {} });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    const cards = page.locator('[data-candidates] > li[data-candidate-id]');
    await expect(cards).toHaveCount(9);
    await page
      .getByRole('button', { name: '新增忙碌時段', exact: true })
      .first()
      .click();
    await confirmBusy(page);
    await expect.poll(() => send !== undefined).toBe(true);
    await page.getByRole('button', { name: '登出' }).click();
    await expect(page.getByRole('button', { name: '重試登出' })).toBeVisible();
    send!();
    await page.waitForTimeout(500);
    await expect(page.getByRole('button', { name: '重試登出' })).toBeVisible();
    await expect(cards).toHaveCount(0);
  });

  test('an older retry never brings a resolved list back', async ({ page }) => {
    const held: import('@playwright/test').Route[] = [];
    const state = await mockReview(page, {
      role: 'manager',
      deliveryFailures: async (count, route) => {
        if (count === 1) await route.fulfill({ status: 500, json: {} });
        else if (count === 2) held.push(route);
        else await route.fulfill({ json: { items: [], truncated: false } });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    const section = page.locator('[data-undelivered]');
    const cards = page.locator('[data-candidates] > li[data-candidate-id]');
    await section.getByRole('button', { name: '再試一次' }).click();
    await expect.poll(() => state.deliveryReads).toBe(2);
    await page.getByRole('button', { name: '重新整理資料' }).click();
    await expect.poll(() => state.deliveryReads).toBe(3);
    await expect(section).toBeHidden();
    await held.pop()!.fulfill({ json: UNSENT });
    await page.waitForTimeout(300);
    await page
      .getByRole('button', { name: '新增忙碌時段', exact: true })
      .first()
      .click();
    await confirmBusy(page);
    await expect(cards).toHaveCount(8);
    await expect(section).toBeHidden();
  });

  test('an empty answer shows nothing at all', async ({ page }) => {
    const state = await mockReview(page, { role: 'manager' });
    await page.goto('/staff?calendarPilot=1');
    await expect(page.locator('[data-candidates] > li').first()).toBeVisible();
    await expect.poll(() => state.deliveryReads).toBe(1);
    await expect(page.locator('[data-undelivered]')).toBeHidden();
    await expect(page.getByText('還沒送到 Google 日曆的預約')).toHaveCount(0);
  });

  test('a failed read costs one line and a retry, never the page', async ({
    page
  }) => {
    const state = await mockReview(page, {
      role: 'manager',
      deliveryFailures: async (count, route) => {
        if (count > 2) {
          await route.fulfill({ json: UNSENT });
          return true;
        }
        await route.fulfill({ status: 500, json: {} });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    const section = page.locator('[data-undelivered]');
    await expect(section).toContainText(
      '還沒送到 Google 日曆的預約目前讀不到。'
    );
    // The review itself is untouched.
    await expect(page.locator('[data-candidates] > li').first()).toBeVisible();
    await expect(page.getByText('9 筆要確認，')).toBeVisible();
    // The button just pressed is redrawn: the focus follows, never to the body.
    await section.getByRole('button', { name: '再試一次' }).click();
    await expect.poll(() => state.deliveryReads).toBe(2);
    await expect(
      section.getByRole('button', { name: '再試一次' })
    ).toBeFocused();
    await section.getByRole('button', { name: '再試一次' }).click();
    await expect(section.locator('li')).toHaveCount(2);
    await expect(section.getByRole('heading')).toBeFocused();
    expect(state.deliveryReads).toBe(3);
  });

  for (const role of ['front_desk', 'consultant'])
    test(`${role} never sends the request and never sees the block`, async ({
      page
    }) => {
      await page.addInitScript((value) => {
        sessionStorage.setItem('calPilotRole', value);
      }, role);
      const state = await mockReview(page, { role });
      await page.goto('/staff?calendarPilot=1');
      await expect(
        page.locator('[data-candidates] > li').first()
      ).toBeVisible();
      await expect(page.locator('[data-undelivered]')).toHaveCount(0);
      expect(state.deliveryReads).toBe(0);
    });

  test('the maintainer reads it as well', async ({ page }) => {
    await page.addInitScript(() =>
      sessionStorage.setItem('calPilotRole', 'system_admin')
    );
    await mockReview(page, {
      role: 'system_admin',
      deliveryFailures: async (_count, route) => {
        await route.fulfill({ json: UNSENT });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    await expect(page.locator('[data-undelivered] li')).toHaveCount(2);
  });
});

test.describe('CAL-PILOT on-demand tools', () => {
  const TOOLS = /calendar-pilot-tools\.[0-9a-f]+\.js/;
  const INVALID = {
    ...REVIEW_BASE,
    candidateId: 'cand_inv_009',
    kind: 'invalid_format',
    status: 'pending',
    displayLabel: '格式需修正',
    ...slot(15, 3),
    validationErrors: ['busy_reason_unknown'],
    before: null
  };
  const withInvalidCandidate = (page: import('@playwright/test').Page) =>
    mockReview(page, {
      role: 'system_admin',
      candidatesGet: async (_count, route) => {
        await route.fulfill({ json: [INVALID] });
        return true;
      }
    });
  test.beforeEach(async ({ page }) => {
    await suppressDailyNotice(page);
    await page.addInitScript(() => {
      sessionStorage.setItem('calPilotCsrf', 'csrf_test_token');
      sessionStorage.setItem('calPilotRole', 'system_admin');
    });
  });

  test('the review page does not fetch the tools until a correction is asked for', async ({
    page
  }) => {
    const fetched: string[] = [];
    page.on('request', (request) => {
      if (TOOLS.test(request.url())) fetched.push(request.url());
    });
    await withInvalidCandidate(page);
    await page.goto('/staff?calendarPilot=1');
    await expect(page.locator('[data-candidates] > li').first()).toBeVisible();
    await page.waitForLoadState('networkidle');
    expect(fetched).toEqual([]);
    // 步驟單自己不需要工具；按了「補上資料」才下載。
    await openSteps(page, '客人預約');
    expect(fetched).toEqual([]);
    await page.keyboard.press('Escape');
    await openCorrection(page);
    await expect(page.getByRole('dialog', { name: '補上資料' })).toBeVisible();
    expect(fetched).toHaveLength(1);
    // The small print above the title is gone; the note says it in plain words.
    await expect(page.locator('.cp-kicker')).toHaveCount(0);
    await expect(page.getByRole('dialog')).toContainText('哪位客人、什麼時候');
    await expect(page.getByRole('dialog')).not.toContainText('只能從選單選');
  });

  test('the maintainer page loads the tools when it opens', async ({
    page
  }) => {
    const fetched: string[] = [];
    page.on('request', (request) => {
      if (TOOLS.test(request.url())) fetched.push(request.url());
    });
    await mockReview(page, { role: 'system_admin' });
    await page.goto(MAINTAINER_URL);
    await expect(
      page.getByRole('heading', { name: '建立合成預約', exact: true })
    ).toBeVisible();
    expect(fetched).toHaveLength(1);
  });

  test('a failed download says so and a page refresh gets it', async ({
    page
  }) => {
    let blocked = true;
    await page.route(TOOLS, async (route) => {
      if (blocked) await route.abort('failed');
      else await route.continue();
    });
    await withInvalidCandidate(page);
    await page.goto('/staff?calendarPilot=1');
    const target = card(page, '格式需修正');
    const drawer = await openCorrection(page, target);
    await expect(
      page.getByRole('dialog', { name: '客人預約' }).getByRole('alert')
    ).toContainText('這個功能目前無法載入，請檢查網路後重新整理頁面');
    await expect(drawer).toHaveCount(0);
    blocked = false;
    await page.getByRole('button', { name: '重新整理頁面' }).click();
    await openCorrection(page);
    await expect(page.getByRole('dialog', { name: '補上資料' })).toBeVisible();
  });

  test('a decision made while the tools load keeps the correction closed', async ({
    page
  }) => {
    let arrive!: () => void;
    const arrived = new Promise<void>((resolve) => (arrive = resolve));
    await page.route(TOOLS, async (route) => {
      await arrived;
      await route.continue();
    });
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => (finish = resolve));
    const state = await mockReview(page, {
      role: 'system_admin',
      candidatesGet: async (count, route) => {
        await route.fulfill({ json: count === 1 ? [INVALID] : [] });
        return true;
      },
      decide: async () => {
        await finished;
        return false;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    const target = card(page, '格式需修正');
    await openCorrection(page, target);
    await page.keyboard.press('Escape');
    const steps = await openSteps(page, '都不是', target);
    await steps.getByRole('button', { name: '不採用這筆事件' }).click();
    await expect.poll(() => state.decisions.length).toBe(1);
    const loaded = page.waitForResponse(TOOLS);
    arrive();
    await loaded;
    await settledScroll(page);
    await expect(page.getByRole('dialog', { name: '補上資料' })).toBeHidden();
    finish();
    await expect(target).toHaveCount(0);
    await expect(page.getByRole('dialog', { name: '補上資料' })).toBeHidden();
  });

  test('the maintainer page offers the same refresh when the tools did not arrive', async ({
    page
  }) => {
    let blocked = true;
    await page.route(TOOLS, async (route) => {
      if (blocked) await route.abort('failed');
      else await route.continue();
    });
    await mockReview(page, { role: 'system_admin' });
    await page.goto(MAINTAINER_URL);
    await expect(page.locator('[data-tools-failed]')).toContainText(
      '這個功能目前無法載入'
    );
    blocked = false;
    await page.getByRole('button', { name: '重新整理頁面' }).click();
    await expect(
      page.getByRole('heading', { name: '建立合成預約', exact: true })
    ).toBeVisible();
  });
});

// C1d-UI: a hand-made Google Calendar event becomes a booking that the system
// takes over. Synthetic names and numbers only; every route is mocked.
const TAKE_START = '2030-09-04T06:00:00.000Z';
const TAKE_END = '2030-09-04T06:30:00.000Z';
const TAKE_NAME = '合成患者甲';
const TAKE_PHONE = '0912345678';
const TAKE_PREFILL = {
  bookingKind: 'initial',
  serviceId: 'service_snoring',
  name: TAKE_NAME,
  phoneDigits: TAKE_PHONE,
  birthMonthDay: '--03-08'
};
const TAKE_DETAIL = {
  candidateId: 'cand_take_001',
  startsAt: TAKE_START,
  prefill: TAKE_PREFILL
};
const takeCandidate = (extra: Record<string, unknown> = {}) => ({
  ...REVIEW_BASE,
  candidateId: 'cand_take_001',
  kind: 'unmatched',
  status: 'unmatched',
  displayLabel: '未對應事件',
  startsAt: TAKE_START,
  endsAt: TAKE_END,
  validationErrors: ['title_format_invalid'],
  titlePrefill: TAKE_PREFILL,
  before: null,
  ...extra
});

type TakeoverMock = {
  candidates: Record<string, unknown>[];
  bookings: Record<string, unknown>[];
  candidateReads: number;
  acknowledged: string[];
  noticeReads: number;
};

/** The review page and the staff workbench of one signed-in staff member. */
async function mockTakeover(
  page: import('@playwright/test').Page,
  options: {
    candidates?: Record<string, unknown>[];
    blocks?: unknown[];
    slots?: unknown[];
    appointments?: unknown[];
    notices?: unknown;
    /** Answers the booking POST; the default is a created booking. */
    booking?: (
      body: Record<string, unknown>,
      route: import('@playwright/test').Route
    ) => Promise<boolean>;
  } = {}
) {
  const state: TakeoverMock = {
    candidates: options.candidates ?? [takeCandidate()],
    bookings: [],
    candidateReads: 0,
    acknowledged: [],
    noticeReads: 0
  };
  await page.route('**/v1/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const json = (body: unknown) => route.fulfill({ json: body });
    if (path === '/v1/calendar-session/me')
      return json({
        actorId: 'opaque_server_staff',
        actorRole: calendarBookingRole
      });
    if (path === '/v1/calendar-session/client-config')
      return json({
        apiKey: 'test-api-key',
        authDomain: 'example.invalid',
        projectId: 'test-project',
        appId: 'test-app-id'
      });
    if (path === '/v1/calendar/status')
      return json({
        health: 'healthy',
        activeSource: null,
        lastSuccessfulSyncAt: null,
        nextScheduledSyncAt: null,
        pendingCandidateCount: state.candidates.length,
        conflictCount: 0,
        expiresAt: '2030-09-30T00:00:00.000Z'
      });
    if (
      path === '/v1/calendar/sources' ||
      path === '/v1/calendar/synthetic-appointments'
    )
      return route.fulfill(MAINTAINER_ONLY_DENIAL);
    if (path === '/v1/calendar/candidates') {
      state.candidateReads += 1;
      return json(state.candidates);
    }
    if (path === '/v1/calendar/availability')
      return json({
        generatedAt: '2030-09-01T00:00:00.000Z',
        sourceVersion: 1,
        blocks: options.blocks ?? []
      });
    if (path === '/v1/calendar/synthetic-patients')
      return json([{ patientCode: 'A17' }]);
    if (path === '/v1/appointments/calendar-takeover-notices') {
      state.noticeReads += 1;
      return json(options.notices ?? { items: [], truncated: false });
    }
    if (path === '/v1/slots')
      return json({
        slots: [
          {
            slotId: 'slot_take_001',
            kind: 'initial',
            startsAt: TAKE_START,
            available: true
          },
          ...(options.slots ?? [])
        ]
      });
    if (path === '/v1/schedule')
      return json({
        publishedVersion: 1,
        publishedAt: '2030-01-01T00:00:00.000Z',
        schedule: initialState().schedule
      });
    if (path === '/v1/bookings' && request.method() === 'GET')
      return json({
        // 往後的日期才有這幾筆；讀一週前沒處理完的那幾次是空的。
        appointments:
          new URL(request.url()).searchParams.get('range') === 'upcoming'
            ? (options.appointments ?? [])
            : []
      });
    if (path === '/v1/bookings' && request.method() === 'POST') {
      const body = request.postDataJSON() as Record<string, unknown>;
      state.bookings.push(body);
      if (await options.booking?.(body, route)) return;
      // The server takes the candidate over: it leaves the pending list.
      state.candidates = state.candidates.filter(
        (item) => item['candidateId'] !== body['calendarCandidateId']
      );
      return route.fulfill({
        status: 201,
        json: {
          appointmentId: 'appointment_take_001',
          status: 'confirmed',
          startsAt: TAKE_START,
          endsAt: TAKE_END
        }
      });
    }
    return route.fulfill({ status: 404, json: {} });
  });
  return state;
}

const TAKE_REVIEW = '/staff?calendarPilot=1&internalTestBooking=1';
const takeCard = (
  page: import('@playwright/test').Page,
  id = 'cand_take_001'
) => page.locator(`[data-candidates] > li[data-candidate-id="${id}"]`);

test.describe('CAL-PILOT takeover of a hand-made event (C1d-UI)', () => {
  test.beforeEach(async ({ page }) => {
    await suppressDailyNotice(page);
    await page.addInitScript((role) => {
      sessionStorage.setItem('calPilotCsrf', 'csrf_test_token');
      sessionStorage.setItem('calPilotRole', role);
    }, calendarBookingRole);
  });

  test('a clinic booking the system cannot read is never offered as a new booking', async ({
    page
  }) => {
    await mockTakeover(page, {
      candidates: [takeCandidate({ appointmentId: 'apt_opaque_001' })]
    });
    await page.goto(TAKE_REVIEW);
    const unread = takeCard(page);
    await expect(unread.locator('strong')).toHaveText(
      '診所自己的一筆預約現在讀不到'
    );
    await expect(unread).toContainText('請先通知維護者');
    await expect(unread).not.toContainText(/新增|多了|合成患者甲/);
    await expect(unread.getByRole('button')).toHaveText(['標記已處理']);
    await expect(unread.locator('.cp-button-primary')).toHaveCount(0);
    await unread.getByRole('button', { name: '標記已處理' }).click();
    await expect(page.getByRole('dialog')).toContainText(
      'Google 日曆和診所都不會變'
    );
  });

  test('a read title fills the form, the time is locked and the booking takes the event over', async ({
    page
  }) => {
    const consoleText: string[] = [];
    page.on('console', (message) => consoleText.push(message.text()));
    const state = await mockTakeover(page);
    await page.goto(TAKE_REVIEW);
    const card = takeCard(page);
    await expect(card).toBeVisible();
    // One primary action on the card; 不新增預約 is the plain one.
    await expect(card.locator('.cp-headline')).toHaveText('日曆上多了一筆預約');
    await expect(card.locator('.cp-detail')).toHaveText(
      `標題寫的是${TAKE_NAME}，初診。`
    );
    await expect(card).not.toContainText('標題看不出是哪位客人、初診還是回診');
    await expect(
      card.getByRole('button', { name: '新增這筆預約' })
    ).toHaveClass(/cp-button-primary/u);
    await expect(card.locator('.cp-button-primary')).toHaveCount(1);
    await card.getByRole('button', { name: '新增這筆預約' }).click();

    // The workbench opens on the booking page; the address never carries the
    // candidate, the name or the number.
    await expect(page.locator('#booking-section')).toBeVisible();
    await expect(page.locator('#booking-suggestion-label')).toHaveText(
      '來自 Google 日曆。客人資料是從日曆標題讀出來的，請核對。'
    );
    await expect(page.locator('[data-locked-time]')).toContainText(
      '照 Google 日曆上的時間，不能改'
    );
    // 14:00 is a first-visit time: nothing to choose, the line says so.
    await expect(page.locator('[data-locked-time]')).toContainText('初診，');
    await expect(page.locator('#booking-kind')).toBeHidden();
    await expect(page.locator('#slots')).toBeHidden();
    await expect(page.locator('#booking-name')).toHaveValue(TAKE_NAME);
    await expect(page.locator('#booking-phone')).toHaveValue(TAKE_PHONE);
    await expect(page.locator('#booking-birth-month')).toHaveValue('3');
    await expect(page.locator('#booking-birth-day')).toHaveValue('8');
    await expect(
      page.locator('#booking-items [data-booking-item="service_snoring"]')
    ).toBeChecked();
    await expect(
      page.locator('#booking-kind input[value="initial"]')
    ).toBeChecked();
    // Programmatic values are not the user's edit: no draft prompt.
    await expect(page.locator('#booking-draft')).toBeHidden();
    const keep = async () =>
      page.evaluate(() =>
        JSON.stringify([
          location.href,
          { ...localStorage },
          { ...sessionStorage }
        ])
      );
    for (const secret of [TAKE_NAME, TAKE_PHONE, encodeURIComponent(TAKE_NAME)])
      expect(await keep()).not.toContain(secret);
    expect(await keep()).not.toContain('cand_take_001');

    await page.locator('#booking-nationality [value="domestic"]').check();
    await page.locator('#booking-notice-channel [value="front_desk"]').check();
    await page.locator('#booking-form button[type="submit"]').click();
    await expect.poll(() => state.bookings.length).toBe(1);
    expect(state.bookings[0]).toMatchObject({
      slotId: 'slot_take_001',
      bookingKind: 'initial',
      serviceId: 'service_snoring',
      noticeChannel: 'front_desk',
      calendarCandidateId: 'cand_take_001',
      intake: {
        name: TAKE_NAME,
        phone: TAKE_PHONE,
        birthDate: '--03-08',
        nationality: 'domestic'
      }
    });
    // Only the candidate id goes; never the event id or an etag.
    expect(Object.keys(state.bookings[0] ?? {})).not.toEqual(
      expect.arrayContaining(['externalEventId', 'etag'])
    );
    await expect(page.locator('#booking-done')).toContainText(
      'Google 日曆上那一格會跟著更新，不會變成兩筆。'
    );
    await expect(page.locator('#booking-done .button-primary')).toHaveText(
      '回日曆審核頁'
    );
    expect(await keep()).not.toContain('cand_take_001');
    expect(consoleText.join('\n')).not.toContain(TAKE_NAME);
    expect(consoleText.join('\n')).not.toContain(TAKE_PHONE);

    // Back on the review page the event is no longer waiting there.
    const reads = state.candidateReads;
    await page.getByRole('button', { name: '回日曆審核頁' }).click();
    await expect(page.locator('.calendar-pilot-root')).toBeVisible();
    await expect.poll(() => state.candidateReads).toBeGreaterThan(reads);
    await expect(takeCard(page)).toHaveCount(0);
  });

  test('a title that cannot be read leaves the form empty and says so', async ({
    page
  }) => {
    await mockTakeover(page, {
      candidates: [takeCandidate({ titlePrefill: undefined })]
    });
    await page.goto(TAKE_REVIEW);
    await takeCard(page).getByRole('button', { name: '新增這筆預約' }).click();
    await expect(page.locator('#booking-suggestion-label')).toContainText(
      '日曆標題讀不出客人資料，請自己填。'
    );
    await expect(page.locator('#booking-name')).toHaveValue('');
    await expect(page.locator('#booking-phone')).toHaveValue('');
    await expect(page.locator('#booking-birth-month')).toHaveValue('');
    await expect(
      page.locator('#booking-items [data-booking-item]:checked')
    ).toHaveCount(0);
    await expect(page.locator('[data-locked-time]')).toBeVisible();
  });

  const REFUSALS = [
    [
      'CALENDAR_TAKEOVER_NOT_AVAILABLE',
      '日曆上這一格已無法接手，請重新整理後再試。',
      '請回審核頁重新整理'
    ],
    [
      'CALENDAR_TAKEOVER_EVENT_CHANGED',
      '這一格在日曆上剛被改過，請重新整理後再核准。',
      '再按一次「新增這筆預約」'
    ],
    [
      'CALENDAR_TAKEOVER_EVENT_IN_USE',
      '這一格已經被用作其他用途（例如不開放時段），請先解除再接手。',
      '請先解除那段不開放的設定'
    ],
    [
      'CALENDAR_TAKEOVER_TIME_DIFFERS',
      '日曆上這一格的開始與結束時間，要和選的時段完全一樣（30 分鐘）才能接手。',
      '把這一格改成 30 分鐘'
    ]
  ] as const;
  for (const [reason, message, next] of REFUSALS)
    test(`${reason} shows the server's words and the next step, and sends no second booking`, async ({
      page
    }) => {
      const state = await mockTakeover(page, {
        booking: async (_body, route) => {
          await route.fulfill({
            status: 409,
            json: { error: { code: 'CONFLICT', message, reason } }
          });
          return true;
        }
      });
      await page.goto(TAKE_REVIEW);
      await takeCard(page)
        .getByRole('button', { name: '新增這筆預約' })
        .click();
      await expect(page.locator('#booking-name')).toHaveValue(TAKE_NAME);
      await page.locator('#booking-nationality [value="domestic"]').check();
      await page
        .locator('#booking-notice-channel [value="front_desk"]')
        .check();
      await page.locator('#booking-form button[type="submit"]').click();
      const bar = page.locator('#booking-form-status');
      await expect(bar).toContainText(message.replace(/。$/u, ''));
      await expect(bar).toContainText(next);
      expect(state.bookings).toHaveLength(1);
      // The form keeps what was filled, so a second try costs nothing.
      await expect(page.locator('#booking-name')).toHaveValue(TAKE_NAME);
      await expect(page.locator('#booking-done')).toBeHidden();
    });

  // #864 r1-calendar-1：審核頁帶著接手旗標把建議的客人交過來時，建立後由系統接手
  // 原本那一格，不會多一格（#865 接上發送端）。
  const suggested = (extra: Record<string, unknown> = {}) =>
    takeCandidate({
      suggestedPatientId: 'patient_opaque_001',
      suggestedPatientName: TAKE_NAME,
      ...extra
    });
  async function openSuggested(page: import('@playwright/test').Page) {
    await page.goto(TAKE_REVIEW);
    await takeCard(page)
      .getByRole('button', { name: `為${TAKE_NAME}建立預約` })
      .click();
    await expect(page.locator('#booking-slot-hint')).toContainText('14:00');
    await page.locator('#booking-items [data-booking-item]').first().check();
    await page.locator('#booking-notice-channel [value="front_desk"]').check();
    await page.locator('#booking-form button[type="submit"]').click();
  }

  test('建議的客人帶接手旗標：送出候選編號，完成後回審核頁不用再標記', async ({
    page
  }) => {
    const state = await mockTakeover(page, { candidates: [suggested()] });
    await openSuggested(page);
    const done = page.locator('#booking-done');
    await expect(done).toContainText(
      'Google 日曆上那一格會跟著更新，不會變成兩筆。'
    );
    expect(state.bookings).toHaveLength(1);
    expect(state.bookings[0]).toMatchObject({
      slotId: 'slot_take_001',
      onBehalfPatientId: 'patient_opaque_001',
      calendarCandidateId: 'cand_take_001'
    });
    await done.getByRole('button', { name: '回日曆審核頁' }).click();
    await expect(page.locator('.calendar-pilot-root')).toBeVisible();
    await expect(page.locator('.calendar-pilot-root')).toContainText(
      '日曆上原本那一格已交給系統'
    );
    await expect(takeCard(page)).toHaveCount(0);
  });

  // 採用後系統會重寫 Google 那一格（一律 30 分鐘），並在診所原本的時間留一格「改期」
  // （worker 的 outbox-processor）。確認框照實寫，也不把 Google 的結束時間當成診所的。
  test('採用 Google 的時間：確認框寫清楚診所改到幾點、Google 日曆會怎樣', async ({
    page
  }) => {
    const before = {
      displayLabel: '診所預約',
      startsAt: '2030-09-09T02:00:00.000Z',
      endsAt: '2030-09-09T02:30:00.000Z'
    };
    const moved = (
      candidateId: string,
      startsAt: string,
      endsAt: string,
      extra: Record<string, unknown> = {}
    ) => ({
      ...REVIEW_BASE,
      candidateId,
      kind: 'update_appointment',
      status: 'pending',
      displayLabel: '診所預約',
      appointmentId: `apt_${candidateId}`,
      appointmentPatientName: TAKE_NAME,
      startsAt,
      endsAt,
      before,
      ...extra
    });
    await mockTakeover(page, {
      candidates: [
        moved('same', '2030-09-10T03:00:00.000Z', '2030-09-10T03:30:00.000Z'),
        moved('long', '2030-09-11T03:00:00.000Z', '2030-09-11T04:00:00.000Z'),
        moved('night', '2030-09-12T15:30:00.000Z', '2030-09-12T17:00:00.000Z'),
        moved('gone', '2030-09-13T03:00:00.000Z', '2030-09-13T03:30:00.000Z', {
          before: null
        }),
        moved(
          'gone_long',
          '2030-09-13T03:00:00.000Z',
          '2030-09-13T04:00:00.000Z',
          { before: null }
        ),
        // 只把結束時間拖長：診所的時間沒變，Google 那一列寫收回多少。
        moved(
          'stretched',
          '2030-09-09T02:00:00.000Z',
          '2030-09-09T03:00:00.000Z'
        )
      ]
    });
    await page.goto(TAKE_REVIEW);
    // 不是 30 分鐘的：兩列都寫到幾點結束，看得出 Google 多出來的那一段會收回。
    for (const [id, clinic, google] of [
      ['same', '9月9日（一）10:00 → 改成9月10日（二）11:00', '不變'],
      [
        'long',
        '9月9日（一）10:00–10:30 → 改成9月11日（三）11:00–11:30',
        '9月11日（三）11:00–12:00 → 改成11:00–11:30'
      ],
      [
        'night',
        '9月9日（一）10:00–10:30 → 改成9月12日（四）23:30–9月13日（五）00:00',
        '9月12日（四）23:30–9月13日（五）01:00 → 改成23:30–9月13日（五）00:00'
      ],
      ['stretched', '不變', '9月9日（一）10:00–11:00 → 改成10:00–10:30'],
      ['gone', '現在讀不到時間 → 改成9月13日（五）11:00', '不變'],
      [
        'gone_long',
        '現在讀不到時間 → 改成9月13日（五）11:00–11:30',
        '9月13日（五）11:00–12:00 → 改成11:00–11:30'
      ]
    ] as const) {
      await page
        .locator(`[data-candidate-id="${id}"]`)
        .getByRole('button', { name: '採用 Google 的時間' })
        .click();
      const detail = page.locator('#cp-confirm-detail');
      await expect(detail.locator('.cp-plan')).toHaveText([
        `診所 ${clinic}`,
        `Google 日曆 ${google}`
      ]);
      await expect(detail).toContainText('診所原本的時間會留一格「改期」。');
      await page.keyboard.press('Escape');
    }
  });

  test('從工作臺回到日曆審核：離開過，其他預約重新讀一次', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2030-09-01T02:00:00.000Z'));
    await mockTakeover(page, {
      candidates: [
        suggested(),
        {
          ...REVIEW_BASE,
          candidateId: 'cand_other',
          kind: 'update_appointment',
          status: 'pending',
          displayLabel: '診所預約',
          appointmentId: 'apt_other',
          ...slot(11, 2),
          before: null
        }
      ]
    });
    let reads = 0;
    await page.route('**/v1/bookings/apt_other', (route) => {
      reads += 1;
      return route.fulfill({
        json: {
          appointmentId: 'apt_other',
          status: 'confirmed',
          ...slot(9, 2),
          bookingKind: 'initial',
          slotId: 'slot_other',
          patientId: 'patient_other'
        }
      });
    });
    await openSuggested(page);
    expect(reads).toBe(1);
    await page
      .locator('#booking-done')
      .getByRole('button', { name: '回日曆審核頁' })
      .click();
    await expect(page.locator('.calendar-pilot-root')).toContainText(
      '日曆上原本那一格已交給系統'
    );
    expect(reads).toBe(2);
  });

  test('結果不明後重讀時沒讀到那個月，按「重試」仍送同一份內容', async ({
    page
  }) => {
    let answered = false;
    const state = await mockTakeover(page, {
      candidates: [suggested()],
      booking: async (_body, route) => {
        if (answered) return false;
        answered = true;
        await route.fulfill({ status: 503, json: {} });
        return true;
      }
    });
    await openSuggested(page);
    const retry = page
      .locator('#booking-form-status')
      .getByRole('button', { name: '重試' });
    await expect(retry).toBeVisible();
    let reads = 0;
    await page.route('**/v1/slots*', (route) => {
      reads += 1;
      return route.fulfill({ json: { slots: [] } });
    });
    await page.getByRole('button', { name: '重新整理資料' }).click();
    await expect.poll(() => reads).toBeGreaterThan(0);
    await expect(page.locator('#slots [data-select-slot]')).toHaveCount(0);
    await retry.click();
    await expect(page.locator('#booking-done')).toContainText(
      'Google 日曆上那一格會跟著更新，不會變成兩筆。'
    );
    expect(state.bookings).toHaveLength(2);
    expect(state.bookings[1]).toEqual(state.bookings[0]);
  });

  test('結果不明、其實已經約成：重讀後那一格已占用，不說被約走，「重試」送同一份內容', async ({
    page
  }) => {
    let answered = false;
    const state = await mockTakeover(page, {
      candidates: [suggested()],
      booking: async (_body, route) => {
        if (answered) return false;
        answered = true;
        await route.fulfill({ status: 503, json: {} });
        return true;
      }
    });
    await openSuggested(page);
    const bar = page.locator('#booking-form-status');
    await expect(bar).toContainText('不確定有沒有建立');
    let reads = 0;
    await page.route('**/v1/slots*', (route) => {
      reads += 1;
      return route.fulfill({
        json: {
          slots: [
            {
              slotId: 'slot_take_001',
              kind: 'initial',
              startsAt: '2030-09-04T06:00:00.000Z',
              available: false
            }
          ]
        }
      });
    });
    await page.getByRole('button', { name: '重新整理資料' }).click();
    await expect.poll(() => reads).toBeGreaterThan(0);
    await expect(page.locator('#slots [data-select-slot]')).toHaveCount(0);
    await expect(page.locator('#booking-slot-hint')).toContainText('14:00');
    await expect(bar).not.toContainText('剛被約走');
    await bar.getByRole('button', { name: '重試' }).click();
    await expect(page.locator('#booking-done')).toBeVisible();
    expect(state.bookings).toHaveLength(2);
    expect(state.bookings[1]).toEqual(state.bookings[0]);
  });

  test('建議的客人但不是 30 分鐘：卡片先說要自己刪 Google 那一格，不送候選編號', async ({
    page
  }) => {
    const state = await mockTakeover(page, {
      candidates: [suggested({ endsAt: '2030-09-04T07:00:00.000Z' })]
    });
    await page.goto(TAKE_REVIEW);
    await expect(takeCard(page).locator('[data-takeover-block]')).toHaveText(
      '這一格不是 30 分鐘。約好之後，請自行刪掉 Google 日曆上那一格。'
    );
    await openSuggested(page);
    await expect(page.locator('.calendar-pilot-root')).toContainText(
      '請先按「標記已處理」，最後再到 Google 日曆刪掉原本那一格。'
    );
    expect(state.bookings[0]).not.toHaveProperty('calendarCandidateId');
  });

  test('建議的客人接手被拒絕：說原因與下一步；改了時間就不接手', async ({
    page
  }) => {
    const other = '2030-09-04T07:00:00.000Z';
    const state = await mockTakeover(page, {
      candidates: [suggested()],
      slots: [
        {
          slotId: 'slot_take_002',
          kind: 'initial',
          startsAt: other,
          available: true
        }
      ],
      booking: async (body, route) => {
        if (body['calendarCandidateId'] === undefined) return false;
        await route.fulfill({
          status: 409,
          json: {
            error: {
              code: 'CONFLICT',
              message: '這一格在日曆上剛被改過，請重新整理後再核准。',
              reason: 'CALENDAR_TAKEOVER_EVENT_CHANGED'
            }
          }
        });
        return true;
      }
    });
    await openSuggested(page);
    await expect(page.locator('#booking-form-status')).toContainText(
      `再按一次「為${TAKE_NAME}建立預約」`
    );
    await page.locator('#slots [data-select-slot="slot_take_002"]').click();
    await expect(page.locator('#booking-suggestion-label')).toContainText(
      '建立後 Google 上那一筆要自己刪掉'
    );
    await page.locator('#booking-form button[type="submit"]').click();
    await expect.poll(() => state.bookings.length).toBe(2);
    expect(state.bookings[1]).toMatchObject({ slotId: 'slot_take_002' });
    expect(state.bookings[1]).not.toHaveProperty('calendarCandidateId');
  });

  // 審核頁先畫好，工作臺自己的程式還在下載：這時按下去，也要等到它開始聽，不能默默丟掉那一筆。
  for (const [name, button, seeded, filled] of [
    ['新增這筆預約', '新增這筆預約', {}, '#booking-name'],
    [
      '為某某建立預約',
      `為${TAKE_NAME}建立預約`,
      {
        kind: 'invalid_format',
        status: 'pending',
        titlePrefill: undefined,
        suggestedPatientId: 'patient_opaque_001',
        suggestedPatientName: TAKE_NAME
      },
      '#booking-suggestion-label'
    ]
  ] as const)
    test(`工作臺的程式還在下載就按「${name}」：載好之後照樣帶過去`, async ({
      page
    }) => {
      const arrived = Promise.withResolvers<void>();
      await page.route(/\/online-panels(\.\w+)?\.js/, async (route) => {
        await arrived.promise;
        await route.continue();
      });
      await mockTakeover(page, { candidates: [takeCandidate(seeded)] });
      await page.goto(TAKE_REVIEW, { waitUntil: 'commit' });
      await page.getByRole('button', { name: button, exact: true }).click();
      await expect(page.locator('.cp-shell')).toHaveCount(0);
      arrived.resolve();
      const field = page.locator(filled);
      await expect(field).toBeVisible();
      if (filled === '#booking-name')
        await expect(field).toHaveValue(TAKE_NAME);
      else await expect(field).toContainText(TAKE_NAME);
    });

  // 工作臺還沒讀完資料就按「為某某建立預約」：等它讀完，不能默默丟掉客人與時間。
  test('按得比工作臺讀資料快，建議的客人與時間還是帶得進來', async ({
    page
  }) => {
    await mockTakeover(page, {
      candidates: [
        takeCandidate({
          suggestedPatientId: 'patient_opaque_001',
          suggestedPatientName: TAKE_NAME
        })
      ]
    });
    let release = () => {};
    const held = new Promise<void>((done) => (release = done));
    await page.route('**/v1/slots*', async (route) => {
      await held;
      await route.fallback();
    });
    await page.goto(TAKE_REVIEW);
    await takeCard(page)
      .getByRole('button', { name: `為${TAKE_NAME}建立預約` })
      .click();
    release();
    await expect(page.locator('#booking-suggestion-label')).toContainText(
      TAKE_NAME
    );
    await expect(page.locator('#booking-slot-hint')).toContainText('14:00');
  });

  /** 帶過來的兩條路：讀得出客人資料的、建議了是哪一位的。 */
  const CARRIED = [
    ['新增這筆預約', {}, '#booking-name'],
    [
      `為${TAKE_NAME}建立預約`,
      {
        suggestedPatientId: 'patient_opaque_001',
        suggestedPatientName: TAKE_NAME
      },
      '#booking-suggestion-label'
    ]
  ] as const;
  /** 那一筆填好了：客人看得到，送出時帶著是日曆上的哪一筆。 */
  async function expectCarried(
    page: import('@playwright/test').Page,
    state: TakeoverMock,
    filled: string
  ) {
    const field = page.locator(filled);
    if (filled === '#booking-name') await expect(field).toHaveValue(TAKE_NAME);
    else await expect(field).toContainText(TAKE_NAME);
    if (filled === '#booking-name')
      await page.locator('#booking-nationality [value="domestic"]').check();
    else
      await page.locator('#booking-items [data-booking-item]').first().check();
    await page.locator('#booking-notice-channel [value="front_desk"]').check();
    await page.locator('#booking-form button[type="submit"]').click();
    await expect.poll(() => state.bookings.length).toBe(1);
    expect(state.bookings[0]).toMatchObject({
      slotId: 'slot_take_001',
      calendarCandidateId: 'cand_take_001'
    });
  }
  /** 扣住工作臺第一次讀的資料，直到 `release`。 */
  async function holdWorkbench(page: import('@playwright/test').Page) {
    const held = Promise.withResolvers<void>();
    await page.route('**/v1/slots*', async (route) => {
      await held.promise;
      await route.fallback();
    });
    return held.resolve;
  }

  for (const [button, extra, filled] of CARRIED) {
    test(`工作臺讀了超過 10 秒才好，按「${button}」帶過來的那一筆照樣打開`, async ({
      page
    }) => {
      await page.clock.install({ time: new Date('2030-09-01T01:00:00.000Z') });
      const state = await mockTakeover(page, {
        candidates: [takeCandidate(extra)]
      });
      const release = await holdWorkbench(page);
      await page.goto(TAKE_REVIEW);
      await takeCard(page).getByRole('button', { name: button }).click();
      await expect(page.locator('.calendar-pilot-root')).toHaveCount(0);
      // 程式都好了，只是還在讀：不說打不開，也不叫人重新整理（帶過來的那一筆會不見）。
      const status = page.locator('#cal-pilot-boot-status');
      for (const [ms, text] of [
        [9_000, '正在讀取工作臺資料…'],
        [2_000, '還在讀取，請再等一下。'],
        [4_000, '還在讀取，請再等一下。']
      ] as const) {
        await page.clock.runFor(ms);
        await expect(status).toHaveText(text);
        await expect(status).toBeVisible();
      }
      release();
      await page.clock.resume();
      await expectCarried(page, state, filled);
    });

    test(`建立預約的樣式第一次抓不到，按「重試」後，「${button}」帶過來的那一筆照樣填好`, async ({
      page
    }) => {
      const state = await mockTakeover(page, {
        candidates: [takeCandidate(extra)]
      });
      await page.route('**/workbench-booking*.css', (route) => route.abort(), {
        times: 1
      });
      await page.goto(TAKE_REVIEW);
      await takeCard(page).getByRole('button', { name: button }).click();
      const note = page.locator('#booking-loading');
      await expect(note).toContainText('建立預約目前無法載入');
      await note.getByRole('button', { name: '重試' }).click();
      await expectCarried(page, state, filled);
    });

    test(`建立預約的樣式第一次抓不到，還沒按「重試」就重新整理資料：「${button}」帶過來的那一筆照樣填好`, async ({
      page
    }) => {
      const state = await mockTakeover(page, {
        candidates: [takeCandidate(extra)]
      });
      await page.route('**/workbench-booking*.css', (route) => route.abort(), {
        times: 1
      });
      await page.goto(TAKE_REVIEW);
      await takeCard(page).getByRole('button', { name: button }).click();
      await expect(page.locator('#booking-loading')).toContainText(
        '建立預約目前無法載入'
      );
      await page.locator('#sync-refresh').click();
      await expectCarried(page, state, filled);
    });

    test(`按了「${button}」，樣式還在下載時登入換成別人：那一筆不帶過去`, async ({
      page
    }) => {
      await mockTakeover(page, { candidates: [takeCandidate(extra)] });
      const asked = Promise.withResolvers<void>();
      const held = Promise.withResolvers<void>();
      await page.route('**/workbench-booking*.css', async (route) => {
        asked.resolve();
        await held.promise;
        await route.continue();
      });
      await page.goto(TAKE_REVIEW);
      await takeCard(page).getByRole('button', { name: button }).click();
      await asked.promise;
      // 沒有重新載入就換了一次登入：和另一個分頁登出、換人登入一樣。
      await swapSignIn(page);
      await page.evaluate(() => (location.hash = '#booking-section'));
      await expect(page.locator('#booking-section')).toBeVisible();
      held.resolve();
      await expect(page.locator('#booking-loading')).toBeEmpty();
      await settle(page);
      await expect(page.locator('#booking-name')).toHaveValue('');
      await expect(page.locator('#booking-suggestion-label')).toBeHidden();
      expect(await page.content()).not.toContain(TAKE_NAME);
    });
  }

  test('a slot taken while the form is open says so and points back to the review page', async ({
    page
  }) => {
    await mockTakeover(page, {
      booking: async (_body, route) => {
        await route.fulfill({
          status: 409,
          json: {
            error: {
              code: 'CONFLICT',
              message: '這個時段剛被預約走或已無法預約，請另選時段。',
              reason: 'SLOT_TAKEN'
            }
          }
        });
        return true;
      }
    });
    await page.goto(TAKE_REVIEW);
    await takeCard(page).getByRole('button', { name: '新增這筆預約' }).click();
    await expect(page.locator('#booking-name')).toHaveValue(TAKE_NAME);
    await page.locator('#booking-nationality [value="domestic"]').check();
    await page.locator('#booking-notice-channel [value="front_desk"]').check();
    await page.locator('#booking-form button[type="submit"]').click();
    await expect(page.locator('#booking-form-status')).toContainText(
      '請回審核頁重新整理，或改用「建立預約」另外約。'
    );
  });

  test('an event that cannot be taken says why on its card, with the next step, and offers no button', async ({
    page
  }) => {
    const blocks = [
      {
        blockId: 'block_take_001',
        kind: 'appointment',
        bookingKind: 'initial',
        startsAt: TAKE_START,
        endsAt: TAKE_END,
        displayLabel: 'A17 初診 止鼾'
      }
    ];
    await mockTakeover(page, {
      blocks,
      candidates: [
        takeCandidate({ candidateId: 'cand_take_booked' }),
        takeCandidate({
          candidateId: 'cand_take_allday',
          startsAt: null,
          endsAt: null,
          titlePrefill: undefined
        }),
        takeCandidate({
          candidateId: 'cand_take_long',
          startsAt: '2030-09-05T06:00:00.000Z',
          endsAt: '2030-09-05T07:00:00.000Z',
          titlePrefill: undefined
        }),
        takeCandidate({
          candidateId: 'cand_take_closed',
          startsAt: '2030-09-06T06:00:00.000Z',
          endsAt: '2030-09-06T06:30:00.000Z',
          titlePrefill: undefined
        })
      ]
    });
    // The fourth one sits on a closed time.
    await page.unroute('**/v1/calendar/availability');
    await page.route('**/v1/calendar/availability', (route) =>
      route.fulfill({
        json: {
          generatedAt: '2030-09-01T00:00:00.000Z',
          sourceVersion: 1,
          blocks: [
            ...blocks,
            {
              blockId: 'block_take_002',
              kind: 'busy',
              bookingKind: null,
              startsAt: '2030-09-06T06:00:00.000Z',
              endsAt: '2030-09-06T06:30:00.000Z',
              displayLabel: '忙碌：休假'
            }
          ]
        }
      })
    );
    await page.goto(TAKE_REVIEW);
    const notes = page.locator('[data-takeover-block]');
    await expect(notes).toHaveCount(4);
    await expect(
      page.getByRole('button', { name: '新增這筆預約' })
    ).toHaveCount(0);
    await expect(notes.nth(0)).toContainText('這個時段已經有人約了。');
    await expect(notes.nth(0)).toContainText('「建立預約」');
    // Nobody could be read from these titles: the headline itself is the reason.
    const headline = (id: string) => takeCard(page, id).locator('.cp-headline');
    await expect(headline('cand_take_allday')).toHaveText(
      '這一格是整天的，或會重複'
    );
    await expect(headline('cand_take_long')).toHaveText('這一格不是 30 分鐘');
    await expect(headline('cand_take_closed')).toHaveText(
      '這段時間已經設成不開放'
    );
    const noteOf = (id: string) =>
      takeCard(page, id).locator('[data-takeover-block]');
    await expect(noteOf('cand_take_allday')).toContainText('Google 日曆');
    await expect(noteOf('cand_take_closed')).toContainText('解除');
    // 能不能新增與下一步只寫一次，不同時叫人「先去工作臺約」。
    await expect(page.getByText('看這一筆寫的是誰')).toHaveCount(0);
    // Every one of them can still be put aside; a readable title says 不新增預約.
    await expect(page.getByRole('button', { name: '標記已處理' })).toHaveCount(
      3
    );
    await expect(page.getByRole('button', { name: '不新增預約' })).toHaveCount(
      1
    );
  });

  for (const width of [320, 375, 390])
    test(`${width}px、文字 200%：不能直接新增的原因與下一步，短詞整組不拆行`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 844 });
      const at = (id: string, startsAt: string | null, endsAt = startsAt) =>
        takeCandidate({
          candidateId: id,
          titlePrefill: undefined,
          startsAt,
          endsAt
        });
      await mockTakeover(page, {
        candidates: [
          at(
            'cand_past',
            '2020-09-04T06:00:00.000Z',
            '2020-09-04T06:30:00.000Z'
          ),
          at('cand_allday', null),
          at(
            'cand_long',
            '2030-09-05T06:00:00.000Z',
            '2030-09-05T07:00:00.000Z'
          ),
          at(
            'cand_off',
            '2030-09-06T06:10:00.000Z',
            '2030-09-06T06:40:00.000Z'
          ),
          at(
            'cand_taken',
            '2030-09-07T06:00:00.000Z',
            '2030-09-07T06:30:00.000Z'
          ),
          at(
            'cand_closed',
            '2030-09-08T06:00:00.000Z',
            '2030-09-08T06:30:00.000Z'
          )
        ],
        blocks: [
          ...(['appointment', 'busy'] as const).map((kind, index) => ({
            blockId: `block_take_00${index}`,
            kind,
            bookingKind: kind === 'busy' ? null : 'initial',
            startsAt: `2030-09-0${7 + index}T06:00:00.000Z`,
            endsAt: `2030-09-0${7 + index}T06:30:00.000Z`,
            displayLabel: '忙碌：休假'
          }))
        ]
      });
      await page.goto(TAKE_REVIEW);
      const cards = page.locator('[data-candidates] > .cp-event');
      await expect(cards).toHaveCount(6);
      await doubleText(page);
      const words = cards.locator(':is(.cp-headline, .cp-subtle)');
      expect(await loosePieces(cards)).toEqual([]);
      expect(
        await splitWords(words, [
          '整天的',
          '或會重複',
          '已經',
          '過了',
          '不開放',
          '時段',
          '半點',
          '分鐘',
          '設定',
          '工作臺',
          '直接新增',
          '標記已處理'
        ])
      ).toEqual([]);
      for (const line of await textLines(words))
        expect(line).not.toMatch(/^[，。、；：」）]/);
    });

  test('an event the server no longer lists stops at the card instead of opening the form', async ({
    page
  }) => {
    const state = await mockTakeover(page);
    await page.goto(TAKE_REVIEW);
    const take = takeCard(page).getByRole('button', {
      name: '新增這筆預約'
    });
    await expect(take).toBeVisible();
    state.candidates = [];
    await take.click();
    await expect(takeCard(page).getByRole('alert')).toContainText(
      '這一筆日曆事件已經不在清單上。'
    );
    await expect(page.locator('#booking-suggestion')).toBeHidden();
    await expect(take).not.toHaveAttribute('aria-disabled', 'true');
  });

  test('an ordinary 建立預約 afterwards drops the carried time and the read answers', async ({
    page
  }) => {
    await mockTakeover(page);
    await page.goto(TAKE_REVIEW);
    await takeCard(page).getByRole('button', { name: '新增這筆預約' }).click();
    await expect(page.locator('#booking-name')).toHaveValue(TAKE_NAME);
    await page.locator('[data-workspace-nav][href="#overview"]').click();
    await page.locator('[data-booking-shortcut]').first().click();
    await expect(page.locator('#booking-suggestion')).toBeHidden();
    await expect(page.locator('[data-locked-time]')).toHaveCount(0);
    await expect(page.locator('#slots')).toBeVisible();
    await expect(page.locator('#booking-name')).toHaveValue('');
    await expect(page.locator('#booking-phone')).toHaveValue('');
  });

  test('送出途中離開、結果不明：按「重試」不再送，也不說沒有建立', async ({
    page
  }) => {
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    const state = await mockTakeover(page, {
      booking: async (_body, route) => {
        await answered;
        await route.fulfill({ status: 503, json: {} });
        return true;
      }
    });
    await page.goto(TAKE_REVIEW);
    await takeCard(page).getByRole('button', { name: '新增這筆預約' }).click();
    await expect(page.locator('#booking-name')).toHaveValue(TAKE_NAME);
    await page.locator('#booking-nationality [value="domestic"]').check();
    await page.locator('#booking-notice-channel [value="front_desk"]').check();
    await page.locator('#booking-form button[type="submit"]').click();
    await expect.poll(() => state.bookings.length).toBe(1);
    await page.evaluate(() => {
      window.location.hash = 'follow-up-section';
    });
    await expect(page.locator('#booking-name')).toHaveValue('');
    answer();
    const status = page.locator('#status');
    await expect(status).toContainText(`${TAKE_NAME}不確定有沒有建立`);
    // 「重試」留在建立預約頁，回到那一頁才按得到。
    await page.evaluate(() => {
      window.location.hash = 'booking-section';
    });
    await page
      .locator('#booking-form-status')
      .getByRole('button', { name: '重試' })
      .click();
    await expect(status).toContainText('沒有再送一次');
    await expect(status).toContainText(`${TAKE_NAME}不確定有沒有建立`);
    expect(state.bookings).toHaveLength(1);
  });

  test('leaving while the booking is on its way never ties the next customer to the calendar event', async ({
    page
  }) => {
    let answer!: (created: boolean) => void;
    const answered = new Promise<boolean>((resolve) => (answer = resolve));
    const state = await mockTakeover(page, {
      booking: async (body, route) => {
        if (body['calendarCandidateId'] === undefined) return false;
        if (await answered) return false;
        await route.fulfill({
          status: 409,
          json: { error: { code: 'SLOT_TAKEN', message: '這個時段已被預約' } }
        });
        return true;
      }
    });
    await page.goto(TAKE_REVIEW);
    await takeCard(page).getByRole('button', { name: '新增這筆預約' }).click();
    await expect(page.locator('#booking-name')).toHaveValue(TAKE_NAME);
    await page.locator('#booking-nationality [value="domestic"]').check();
    await page.locator('#booking-notice-channel [value="front_desk"]').check();
    await page.locator('#booking-form button[type="submit"]').click();
    await expect.poll(() => state.bookings.length).toBe(1);
    await page.evaluate(() => {
      window.location.hash = 'follow-up-section';
    });
    await expect(page.locator('#follow-up-section')).toBeVisible();
    await expect(page.locator('#booking-name')).toHaveValue('');
    answer(false);
    // The answer still reaches the staff member, with the customer's name.
    await expect(page.locator('#status')).toContainText(`${TAKE_NAME}沒有建立`);
    await expect(page.locator('#status')).toContainText('日曆審核頁再試一次');

    // The next customer starts from an empty form and is a plain booking.
    await page.evaluate(() => {
      window.location.hash = 'booking-section';
    });
    await expect(page.locator('#booking-section')).toBeVisible();
    await expect(page.locator('[data-locked-time]')).toHaveCount(0);
    await expect(page.locator('#booking-suggestion')).toBeHidden();
    await expect(page.locator('#booking-name')).toHaveValue('');
    await page.locator('#booking-name').fill('合成患者乙');
    await page.locator('#booking-phone').fill('0987654321');
    await page.locator('#booking-birth-month').fill('05');
    await page.locator('#booking-birth-day').fill('20');
    await page.locator('#booking-nationality [value="domestic"]').check();
    await page.locator('#booking-notice-channel [value="front_desk"]').check();
    await page.locator('#booking-items [data-booking-item]').first().check();
    await chooseCalendarSlot(page.locator('#slots'));
    await page.locator('#booking-form button[type="submit"]').click();
    await expect.poll(() => state.bookings.length).toBe(2);
    expect(state.bookings[1]).not.toHaveProperty('calendarCandidateId');
    expect(state.bookings[1]).toMatchObject({
      intake: { name: '合成患者乙' }
    });
  });

  test('a booking that succeeds after the staff member left only says so', async ({
    page
  }) => {
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    const state = await mockTakeover(page, {
      booking: async () => {
        await answered;
        return false;
      }
    });
    await page.goto(TAKE_REVIEW);
    await takeCard(page).getByRole('button', { name: '新增這筆預約' }).click();
    await page.locator('#booking-nationality [value="domestic"]').check();
    await page.locator('#booking-notice-channel [value="front_desk"]').check();
    await page.locator('#booking-form button[type="submit"]').click();
    await expect.poll(() => state.bookings.length).toBe(1);
    await page.evaluate(() => {
      window.location.hash = 'follow-up-section';
    });
    await expect(page.locator('#follow-up-section')).toBeVisible();
    answer();
    await expect(page.locator('#status')).toContainText(`已約好：${TAKE_NAME}`);
    await expect(page.locator('#follow-up-section')).toBeVisible();
    await page.evaluate(() => {
      window.location.hash = 'booking-section';
    });
    await expect(page.locator('#booking-done')).toBeHidden();
    await expect(page.locator('#booking-name')).toHaveValue('');
  });

  test('a half filled booking is asked about before the calendar takes its place', async ({
    page
  }) => {
    await mockTakeover(page);
    // The workbench of the same test session, with a form filled halfway.
    await page.goto('/staff?internalTestBooking=1#booking-section');
    await expect(page.locator('#booking-section')).toBeVisible();
    await page.locator('#booking-name').fill('合成患者乙');
    const takeOver = async () => {
      await page.evaluate(() => {
        window.location.hash = 'overview';
      });
      await page.evaluate((detail) => {
        window.dispatchEvent(
          new CustomEvent('beauessence:calendar-booking-takeover', { detail })
        );
      }, TAKE_DETAIL);
    };
    await takeOver();
    const dialog = page.locator('.confirm-dialog');
    await expect(dialog).toContainText('還有填到一半的內容');
    await dialog.getByRole('button', { name: '先不要' }).click();
    await expect(page.locator('#booking-name')).toHaveValue('合成患者乙');
    await expect(page.locator('[data-locked-time]')).toHaveCount(0);
    await expect(page.locator('#booking-form-status')).toContainText(
      '日曆那一筆沒有打開'
    );
    await takeOver();
    await dialog.getByRole('button', { name: '清掉並打開' }).click();
    await expect(page.locator('#booking-name')).toHaveValue(TAKE_NAME);
    await expect(page.locator('[data-locked-time]')).toBeVisible();
  });

  test('leaving the booking page clears what the calendar brought, also on coming back by the menu', async ({
    page
  }) => {
    await mockTakeover(page);
    await page.goto(TAKE_REVIEW);
    await takeCard(page).getByRole('button', { name: '新增這筆預約' }).click();
    await expect(page.locator('#booking-name')).toHaveValue(TAKE_NAME);
    await page.evaluate(() => {
      window.location.hash = 'follow-up-section';
    });
    await expect(page.locator('#follow-up-section')).toBeVisible();
    // Gone from the form at once, not only when it is opened again.
    await expect(page.locator('#booking-name')).toHaveValue('');
    await expect(page.locator('#booking-phone')).toHaveValue('');
    await page.evaluate(() => {
      window.location.hash = 'booking-section';
    });
    await expect(page.locator('#booking-section')).toBeVisible();
    await expect(page.locator('[data-locked-time]')).toHaveCount(0);
    await expect(page.locator('#slots')).toBeVisible();
    await expect(
      page.locator('#booking-kind label').filter({ hasText: '回診' })
    ).toBeVisible();
  });
});

const NOTICES = {
  items: [
    {
      appointmentId: 'apt_opaque_a',
      patientName: TAKE_NAME,
      startsAt: TAKE_START,
      reason: 'changed_since_approval',
      recordedAt: '2030-09-04T07:00:00.000Z'
    },
    {
      appointmentId: 'apt_opaque_b',
      reason: 'event_gone',
      recordedAt: '2030-09-04T08:00:00.000Z'
    }
  ],
  truncated: false
};

test.describe('CAL-PILOT takeovers that need a person (C1d-UI)', () => {
  test.beforeEach(async ({ page }) => {
    await suppressDailyNotice(page);
  });

  for (const role of ['front_desk', 'manager', 'system_admin'])
    test(`${role} sees who, when and one plain sentence, and 知道了 clears the row`, async ({
      page
    }) => {
      await page.addInitScript((value) => {
        sessionStorage.setItem('calPilotCsrf', 'csrf_test_token');
        sessionStorage.setItem('calPilotRole', value);
      }, role);
      const state = await mockReview(page, {
        role,
        takeoverNotices: async (_count, route) => {
          await route.fulfill({ json: NOTICES });
          return true;
        }
      });
      await page.goto('/staff?calendarPilot=1');
      const section = page.locator('[data-undelivered]');
      await expect(section).toBeVisible();
      await expect(
        section.getByRole('heading', { name: 'Google 日曆上沒跟著改的' })
      ).toBeVisible();
      const rows = section.locator('[data-takeover-notice]');
      await expect(rows).toHaveCount(2);
      await expect(rows.nth(0)).toContainText(TAKE_NAME);
      await expect(rows.nth(0)).toContainText(
        '預約是對的。日曆上那一格在新增之後又被改過，請到 Google 日曆看一下那個時間。'
      );
      await expect(rows.nth(1)).toContainText('已刪除或封存的客人');
      await expect(rows.nth(1)).toContainText('日曆上原本那一格找不到了');
      await expect(rows.nth(1)).toContainText('不用處理');
      expect(await loosePieces(section)).toEqual([]);
      await expect(section.getByRole('button', { name: '知道了' })).toHaveCount(
        2
      );
      await rows.nth(0).getByRole('button', { name: '知道了' }).click();
      await expect.poll(() => state.acknowledged).toEqual(['apt_opaque_a']);
      await expect(rows).toHaveCount(1);
      await rows.nth(0).getByRole('button', { name: '知道了' }).click();
      await expect
        .poll(() => state.acknowledged)
        .toEqual(['apt_opaque_a', 'apt_opaque_b']);
      await expect(section).toBeHidden();
      // The page keeps working: the candidate list is still there.
      await expect(
        page.locator('[data-candidates] > li').first()
      ).toBeVisible();
    });

  // 盲測 12/17 第 11 項：390「知道了」貼著上一行字；1280 字偏上、沒和按鈕對齊中線；
  // 900 第一則兩行、第二則一行。每一則都是「誰」一行、「要做什麼」一行。
  test('each takeover notice is two lines; 知道了 sits on their middle when wide and well below them on a phone', async ({
    page
  }) => {
    await page.addInitScript(() => {
      sessionStorage.setItem('calPilotCsrf', 'csrf_test_token');
      sessionStorage.setItem('calPilotRole', 'front_desk');
    });
    await mockReview(page, {
      role: 'front_desk',
      takeoverNotices: async (_count, route) => {
        await route.fulfill({ json: NOTICES });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    const rows = page.locator('[data-takeover-notice]');
    await expect(rows).toHaveCount(2);
    for (const width of [390, 900, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      for (const index of [0, 1]) {
        const shape = await rows.nth(index).evaluate((node) => {
          const box = (selector: string) =>
            node.querySelector(selector)!.getBoundingClientRect();
          const who = box('strong');
          const what = box('p.cp-subtle');
          const button = box('button');
          return {
            stacked: what.top >= who.bottom - 1,
            middle:
              Math.abs(
                (who.top + what.bottom) / 2 - (button.top + button.bottom) / 2
              ) <= 2,
            below: button.top - what.bottom,
            inside: button.right <= node.getBoundingClientRect().right + 0.5
          };
        });
        const label = `${width} #${index} ${JSON.stringify(shape)}`;
        expect(shape.stacked, label).toBe(true);
        expect(shape.inside, label).toBe(true);
        if (width === 390)
          expect(shape.below, label).toBeGreaterThanOrEqual(12);
        else expect(shape.middle, label).toBe(true);
      }
    }
  });

  test('a manager gets the unsent bookings and the takeover notices in one block', async ({
    page
  }) => {
    await page.addInitScript(() => {
      sessionStorage.setItem('calPilotCsrf', 'csrf_test_token');
      sessionStorage.setItem('calPilotRole', 'manager');
    });
    await mockReview(page, {
      role: 'manager',
      deliveryFailures: async (_count, route) => {
        await route.fulfill({ json: UNSENT });
        return true;
      },
      takeoverNotices: async (_count, route) => {
        await route.fulfill({ json: NOTICES });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    const section = page.locator('[data-undelivered]');
    await expect(section.locator('h2')).toHaveText([
      '還沒送到 Google 日曆的預約',
      'Google 日曆上沒跟著改的'
    ]);
    await expect(section.locator('[data-takeover-notice]')).toHaveCount(2);
    await expect(section).toContainText('林小安');
  });

  test('the block is only downloaded when there is something in it, and says so when it cannot be', async ({
    page
  }) => {
    await page.addInitScript(() => {
      sessionStorage.setItem('calPilotCsrf', 'csrf_test_token');
      sessionStorage.setItem('calPilotRole', 'front_desk');
    });
    let fetched = 0;
    await page.route(/calendar-notices\.[0-9a-f]+\.js/, (route) => {
      fetched += 1;
      return route.abort();
    });
    let items: typeof NOTICES.items = [];
    await mockReview(page, {
      role: 'front_desk',
      takeoverNotices: async (_count, route) => {
        await route.fulfill({ json: { items, truncated: false } });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    await expect(page.locator('[data-candidates] > li').first()).toBeVisible();
    expect(fetched).toBe(0);
    await expect(page.locator('[data-undelivered]')).toHaveCount(0);
    items = NOTICES.items;
    await page.getByRole('button', { name: '重新整理資料' }).click();
    await expect(
      page
        .locator('[data-undelivered]')
        .getByRole('button', { name: '重新整理頁面' })
    ).toBeVisible();
    expect(fetched).toBeGreaterThan(0);
    // The review itself goes on.
    await expect(page.locator('[data-candidates] > li').first()).toBeVisible();
  });

  test('a failed 知道了 stays on its row, in Chinese, and can be tried again', async ({
    page
  }) => {
    await page.addInitScript(() => {
      sessionStorage.setItem('calPilotCsrf', 'csrf_test_token');
      sessionStorage.setItem('calPilotRole', 'front_desk');
    });
    await mockReview(page, {
      role: 'front_desk',
      takeoverNotices: async (_count, route) => {
        await route.fulfill({ json: NOTICES });
        return true;
      }
    });
    let refuse = true;
    await page.route(
      '**/v1/appointments/calendar-takeover-notices/*/acknowledge',
      async (route) => {
        if (refuse) {
          await route.fulfill({
            status: 503,
            json: {
              error: {
                code: 'SERVICE_UNAVAILABLE',
                message: '服務暫時無法使用，請稍後再試。'
              }
            }
          });
          return;
        }
        await route.fallback();
      }
    );
    await page.goto('/staff?calendarPilot=1');
    const row = page.locator('[data-takeover-notice]').first();
    const button = row.getByRole('button', { name: '知道了' });
    // 錯誤獨佔最下面一行，不把按鈕擠走：寬畫面按鈕在字的右邊、手機在字的下面，
    // 剛按的地方再按一次都還是這顆（審查 #832）。
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.reload();
      const before = (await button.boundingBox())!;
      await button.click();
      await expect(row.getByRole('alert')).toContainText('請稍後再試');
      await expect(button).toBeEnabled();
      const after = (await button.boundingBox())!;
      expect(Math.abs(after.x - before.x), `${width} x`).toBeLessThanOrEqual(1);
      expect(Math.abs(after.y - before.y), `${width} y`).toBeLessThanOrEqual(1);
    }
    refuse = false;
    await row.getByRole('button', { name: '知道了' }).click();
    await expect(page.locator('[data-takeover-notice]')).toHaveCount(1);
  });

  // 重讀和「知道了」誰先到都可能：讀到的是收下以前的清單，也不能留著或又跑回來。
  test.describe('知道了還在送，同時重新整理', () => {
    const [mine, other] = NOTICES.items as [
      (typeof NOTICES.items)[number],
      (typeof NOTICES.items)[number]
    ];
    const rows = (page: import('@playwright/test').Page) =>
      page.locator('[data-takeover-notice]');
    const one = (page: import('@playwright/test').Page) =>
      page.locator(`[data-takeover-notice="${mine.appointmentId}"]`);
    const refresh = (page: import('@playwright/test').Page) =>
      page.getByRole('button', { name: '重新整理資料' });
    /** 櫃台的審核頁，兩筆要看；收下的就不再列。 */
    async function review(
      page: import('@playwright/test').Page,
      options: Omit<NonNullable<Parameters<typeof mockReview>[1]>, 'role'> = {}
    ) {
      await page.addInitScript(() => {
        sessionStorage.setItem('calPilotCsrf', 'csrf_test_token');
        sessionStorage.setItem('calPilotRole', 'front_desk');
      });
      const state = await mockReview(page, {
        role: 'front_desk',
        takeoverNotices: async (_count, route) => {
          await route.fulfill({
            json: {
              items: [mine, other].filter(
                (item) => !state.acknowledged.includes(item.appointmentId)
              ),
              truncated: false
            }
          });
          return true;
        },
        ...options
      });
      return state;
    }
    /** 扣住「知道了」的回答。 */
    async function holdAcknowledge(
      page: import('@playwright/test').Page,
      answer: (route: import('@playwright/test').Route) => Promise<void>
    ) {
      const asked = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      await page.route('**/acknowledge', async (route) => {
        asked.resolve();
        await released.promise;
        return answer(route);
      });
      return { asked: asked.promise, release: released.resolve };
    }

    test('先畫好重讀到的（還有那一筆），才收下：那一筆拿掉，焦點不亂跑', async ({
      page
    }) => {
      const state = await review(page);
      const sent = await holdAcknowledge(page, (route) => route.fallback());
      await page.goto('/staff?calendarPilot=1');
      await one(page).getByRole('button').click();
      await sent.asked;
      await refresh(page).click();
      await expect.poll(() => state.noticeReads).toBe(2);
      await expect(one(page).getByRole('button')).toHaveText('知道了');
      await refresh(page).focus();
      sent.release();
      await expect(one(page)).toHaveCount(0);
      await expect(rows(page)).toHaveCount(1);
      await expect(refresh(page)).toBeFocused();
    });

    test('先收下，才畫出收下以前讀到的清單：不會又跑回來', async ({ page }) => {
      const asked = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      let slow = false;
      const state = await review(page, {
        candidatesGet: async () => {
          if (slow) {
            asked.resolve();
            await released.promise;
          }
          return false;
        }
      });
      await page.goto('/staff?calendarPilot=1');
      await expect(rows(page)).toHaveCount(2);
      slow = true;
      const read = page.waitForResponse('**/calendar-takeover-notices');
      await refresh(page).click();
      await read;
      await asked.promise;
      await one(page).getByRole('button').click();
      await expect.poll(() => state.acknowledged).toEqual([mine.appointmentId]);
      await expect(one(page)).toHaveCount(0);
      // 記住畫面上這一個區塊，等它整個換掉才算重畫好。
      const old = await page.locator('[data-undelivered]').elementHandle();
      released.resolve();
      await expect
        .poll(() => old.evaluate((node) => node.isConnected))
        .toBe(false);
      await expect(rows(page)).toHaveCount(1);
      await expect(one(page)).toHaveCount(0);
    });

    test('收下以後，同一筆又有新的一件：照樣列出來', async ({ page }) => {
      const later = { ...mine, recordedAt: '2030-09-20T07:00:00.000Z' };
      const state = await review(page, {
        takeoverNotices: async (count, route) => {
          await route.fulfill({
            json: { items: [count === 1 ? mine : later], truncated: false }
          });
          return true;
        }
      });
      await page.goto('/staff?calendarPilot=1');
      await one(page).getByRole('button').click();
      await expect.poll(() => state.acknowledged).toHaveLength(1);
      await expect(one(page)).toHaveCount(0);
      await refresh(page).click();
      await expect(one(page)).toHaveCount(1);
    });

    test('重畫以後才知道沒有收下：看得到原因，那一筆還在，可以再按', async ({
      page
    }) => {
      const state = await review(page);
      const sent = await holdAcknowledge(page, (route) =>
        route.fulfill({
          status: 503,
          json: { error: { code: 'SERVICE_UNAVAILABLE' } }
        })
      );
      await page.goto('/staff?calendarPilot=1');
      await one(page).getByRole('button').click();
      await sent.asked;
      await refresh(page).click();
      await expect.poll(() => state.noticeReads).toBe(2);
      await expect(one(page).getByRole('button')).toHaveText('知道了');
      sent.release();
      await expect(page.locator('.cp-shell')).toContainText('請稍後再試');
      await page.unroute('**/acknowledge');
      await one(page).getByRole('button').click();
      await expect(one(page)).toHaveCount(0);
      await expect(rows(page)).toHaveCount(1);
    });
  });

  test('a role without calendar review sends no notice request and sees no block', async ({
    page
  }) => {
    await page.addInitScript(() => {
      sessionStorage.setItem('calPilotCsrf', 'csrf_test_token');
      sessionStorage.setItem('calPilotRole', 'case_manager');
    });
    const state = await mockReview(page, { role: 'case_manager' });
    await page.goto('/staff?calendarPilot=1');
    await expect(page.locator('[data-candidates] > li').first()).toBeVisible();
    expect(state.noticeReads).toBe(0);
    await expect(page.locator('[data-undelivered]')).toHaveCount(0);
  });

  test('a notice that cannot be read costs nothing: the review page still opens', async ({
    page
  }) => {
    await page.addInitScript(() => {
      sessionStorage.setItem('calPilotCsrf', 'csrf_test_token');
      sessionStorage.setItem('calPilotRole', 'front_desk');
    });
    await mockReview(page, {
      role: 'front_desk',
      takeoverNotices: async (_count, route) => {
        await route.fulfill({ status: 500, json: {} });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    await expect(page.locator('[data-candidates] > li').first()).toBeVisible();
    await expect(page.locator('[data-undelivered]')).toHaveCount(0);
  });
});

test.describe('CAL-PILOT correction dialog chooses nothing for staff', () => {
  test('nothing is chosen in advance, the Google time is in plain sight, with one main button', async ({
    page
  }) => {
    await suppressDailyNotice(page);
    await page.addInitScript(() => {
      sessionStorage.setItem('calPilotCsrf', 'csrf_test_token');
      sessionStorage.setItem('calPilotRole', 'manager');
    });
    // Today is fixed so the bookable days do not depend on the real date.
    await page.clock.setFixedTime(new Date('2030-09-02T01:00:00.000Z'));
    const state = await mockReview(page, { role: 'manager' });
    state.candidates = [
      {
        ...REVIEW_BASE,
        candidateId: 'cand_fmt_001',
        kind: 'invalid_format',
        status: 'pending',
        displayLabel: '格式需修正',
        startsAt: '2030-09-12T06:00:00.000Z',
        endsAt: '2030-09-12T06:30:00.000Z',
        validationErrors: ['title_format_invalid'],
        before: null
      }
    ];
    await page.goto('/staff?calendarPilot=1');
    const dialog = await openCorrection(page);
    await expect(dialog).toBeVisible();
    for (const old of [
      '合成患者',
      '修正類型',
      '重新檢查並核准',
      '只能從選單選'
    ])
      await expect(dialog).not.toContainText(old);
    // 是預約還是忙碌，在卡片上就選好了，這裡不再問一次。
    await expect(dialog).not.toContainText('這是哪一種');
    await expect(dialog.getByLabel('客人')).toBeVisible();
    await expect(
      dialog.getByRole('button', { name: '建立這筆預約' })
    ).toHaveClass(/cp-button-primary/u);
    await expect(dialog.locator('.cp-button-primary')).toHaveCount(1);
    // The event's time is written out; the day and the time wait for a choice.
    await expect(dialog).toContainText('Google 日曆：9月12日（四）14:00–14:30');
    const day = dialog.locator('[data-slot-day]');
    const time = dialog.locator('select[name="startsAt"]');
    await expect(
      dialog.getByRole('link', { name: '在 Google 日曆打開' })
    ).toHaveAttribute(
      'href',
      'https://calendar.google.com/calendar/r/day/2030/9/12'
    );
    await expect(day).toHaveValue('');
    await expect(time).toHaveValue('');
    // What cannot be chosen yet is really off, not only empty.
    await expect(day).toBeDisabled();
    await expect(time).toBeDisabled();
    await dialog
      .locator('[name="bookingKind"]')
      .selectOption({ label: '初診' });
    await expect(day).toHaveValue('');
    await expect(day).toBeEnabled();
    await expect(time).toBeDisabled();
    await day.selectOption('2030-9-12');
    await expect(time).toHaveValue('');
    await expect(time).toBeEnabled();
    await time.selectOption('2030-09-12T06:00:00.000Z');
  });
});

// 2026-12-25：一張卡的時間只寫一次。診所與 Google 日曆各是一個可以直接按的時間塊，
// 塊裡是來源、日期、時間與按下去的動作。
test.describe('CAL-PILOT time blocks', () => {
  test.beforeEach(async ({ page }) => {
    await suppressDailyNotice(page);
    await page.addInitScript((role) => {
      if (sessionStorage.getItem('calPilotCsrf') === null)
        sessionStorage.setItem('calPilotCsrf', 'csrf_test_token');
      sessionStorage.setItem('calPilotRole', role);
    }, calendarBookingRole);
  });

  for (const width of [320, 375, 390, 768, 1280])
    test(`both times are written once and are themselves the two choices, equal in weight, at ${width}px`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await mockReview(page);
      await page.goto('/staff?calendarPilot=1');
      for (const [title, clinic, google] of [
        ['測試患者 17 初診 止鼾', '9月8日（日）14:00', '9月9日（一）10:00'],
        ['測試患者 19 初診 止鼾', '9月12日（四）13:00', '9月12日（四）10:00']
      ] as const) {
        const target = card(page, title);
        await expect(target.getByRole('button')).toHaveText([
          `診所 ${clinic} 保留診所的時間`,
          `Google 日曆 ${google} 採用 Google 的時間`
        ]);
        // Nothing else on the card repeats a time.
        expect(
          (await target.innerText()).match(/\d\d:\d\d/gu),
          title
        ).toHaveLength(2);
        const [left, right] = await target
          .getByRole('button')
          .evaluateAll((nodes) =>
            nodes.map((node) => {
              const box = node.getBoundingClientRect();
              const act = document.createRange();
              act.selectNodeContents(node.lastElementChild!);
              const time = node.querySelector('.cp-when:last-of-type')!;
              const style = getComputedStyle(node);
              return {
                size: [Math.round(box.width), Math.round(box.height)],
                looks: [
                  style.backgroundColor,
                  style.borderTopColor,
                  getComputedStyle(time).color,
                  getComputedStyle(time).fontSize
                ],
                actLines: new Set(
                  [...act.getClientRects()].map((rect) => Math.round(rect.top))
                ).size,
                arrow: getComputedStyle(node.parentElement!, '::before').content
              };
            })
          );
        expect(left).toEqual(right);
        expect(left!.actLines).toBe(1);
        // Changed on both sides or on one: no arrow says which is newer.
        expect(left!.arrow).toBe('none');
      }
      expect(await page.evaluate(cardOverflowProbe)).toEqual([]);
    });

  test('a card with one time writes it once in the same block, and every state reads in one typeface', async ({
    page
  }) => {
    const state = await mockReview(page);
    state.candidates.push({
      ...REVIEW_BASE,
      candidateId: 'cand_del_012',
      kind: 'cancel_appointment',
      status: 'pending',
      displayLabel: 'A21 初診 止鼾',
      appointmentId: 'apt_opaque_012',
      startsAt: null,
      endsAt: null,
      before: {
        kind: 'appointment',
        displayLabel: 'A21 初診 止鼾',
        ...slot(18, 2)
      }
    });
    await page.goto('/staff?calendarPilot=1');
    // A deleted booking: the time on one side, 已刪除 on the other, each with
    // what pressing it does.
    await expect(
      card(page, '測試患者 21 初診 止鼾').getByRole('button')
    ).toHaveText([
      '診所 9月18日（三）10:00 保留診所預約',
      'Google 日曆 已刪除 取消這筆預約'
    ]);
    // Only the clinic side can be kept: the other block is text, not a button.
    const kept = card(page, '測試患者 22 初診 醫美');
    await expect(kept.getByRole('button')).toHaveText([
      '診所 9月17日（二）14:00 保留診所預約'
    ]);
    await expect(kept.locator('.cp-diff dd').last()).toHaveText(
      'Google 日曆 已刪除'
    );
    const busy = card(page, '忙碌：會議');
    await expect(busy.locator('.cp-diff dd')).toHaveText([
      'Google 日曆 9月4日（三）09:00–09:30'
    ]);
    expect((await busy.innerText()).match(/09:00/gu)).toHaveLength(1);
    const face = (scope: ReturnType<typeof card>, text: string) =>
      scope
        .locator('.cp-diff')
        .getByText(text, { exact: true })
        .evaluate((node) => {
          const style = getComputedStyle(node);
          return [style.fontFamily, style.fontSize, style.fontWeight];
        });
    expect(await face(kept, '已刪除')).toEqual(
      await face(card(page, '未對應事件'), '讀不到時間')
    );
  });

  test('cards are listed by date, unreadable times last', async ({ page }) => {
    const state = await mockReview(page);
    state.candidates.reverse();
    await page.goto('/staff?calendarPilot=1');
    const ids = page.locator('[data-candidates] > li');
    await expect(ids).toHaveCount(9);
    expect(
      await ids.evaluateAll((nodes) =>
        nodes.map((node) => (node as HTMLElement).dataset['candidateId'])
      )
    ).toEqual([
      'cand_blk_001',
      'cand_upd_002',
      'cand_blk_003',
      'cand_blk_004',
      'cand_cnf_005',
      'cand_clc_006',
      'cand_blk_008',
      'cand_ccl_010',
      'cand_unm_007'
    ]);
    await expect(page.locator('[data-lead]')).toContainText(
      '9 筆要確認，照日期排。'
    );
  });

  // OWNER-ANSWERS-2026-12-27：整天的事件寫出是哪一天，排在那一天有時間的前面。
  for (const width of [390, 1280])
    test(`整天的事件寫出是哪一天，照那一天排（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 844 });
      const card = (id: string, extra: Record<string, unknown> = {}) => ({
        ...REVIEW_BASE,
        candidateId: id,
        kind: 'unmatched',
        status: 'unmatched',
        displayLabel: '未對應事件',
        startsAt: null,
        endsAt: null,
        before: null,
        ...extra
      });
      await mockReview(page, {
        candidatesGet: async (_, route) => {
          await route.fulfill({
            json: [
              // 舊的卡片沒有日期：和以前一樣排最後。
              card('cand_old'),
              card('cand_timed', slot(10, 1)),
              card('cand_days', {
                allDay: { startDate: '2030-09-11', endDate: '2030-09-14' }
              }),
              card('cand_day', { allDay: { startDate: '2030-09-10' } }),
              card('cand_moved', {
                kind: 'update_appointment',
                status: 'pending',
                displayLabel: '診所預約',
                appointmentId: 'apt_allday_002',
                appointmentPatientName: '王小明',
                allDay: { startDate: '2030-09-12' },
                before: {
                  kind: 'appointment',
                  displayLabel: '診所預約',
                  ...slot(8, 2)
                }
              })
            ]
          });
          return true;
        }
      });
      await page.goto('/staff?calendarPilot=1');
      const items = page.locator('[data-candidates] > li');
      await expect(items).toHaveCount(5);
      expect(
        await items.evaluateAll((nodes) =>
          nodes.map((node) => (node as HTMLElement).dataset['candidateId'])
        )
      ).toEqual([
        'cand_moved',
        'cand_day',
        'cand_timed',
        'cand_days',
        'cand_old'
      ]);
      const google = (id: string) =>
        page.locator(`[data-candidate-id="${id}"] .cp-diff dd`).last();
      await expect(google('cand_day')).toHaveText(
        'Google 日曆 9月10日（二）整天'
      );
      await expect(google('cand_days')).toHaveText(
        'Google 日曆 9月11日（三）–9月13日（五）整天'
      );
      await expect(google('cand_moved')).toHaveText(
        'Google 日曆 9月12日（四）整天'
      );
      await expect(google('cand_timed')).toHaveText(
        'Google 日曆 9月10日（二）09:00'
      );
      await expect(google('cand_old')).toHaveText('Google 日曆 讀不到時間');
      // 兩個日期一樣大，大字只給「整天」。
      const sizes = await google('cand_days')
        .locator('.cp-when')
        .evaluateAll((nodes) =>
          nodes.map((node) => [
            node.textContent,
            Number.parseFloat(getComputedStyle(node).fontSize)
          ])
        );
      expect(sizes.map(([text]) => text)).toEqual([
        '9月11日（三）–9月13日（五）',
        '整天'
      ]);
      expect(sizes[1]![1]).toBeGreaterThan(sizes[0]![1] as number);
      // 開日曆的連結到那一天；跨多天的到第一天。舊的卡片只打開日曆。
      for (const [id, day] of [
        ['cand_day', '/day/2030/9/10'],
        ['cand_days', '/day/2030/9/11'],
        ['cand_old', '']
      ])
        await expect(
          page
            .locator(`[data-candidate-id="${id}"]`)
            .getByRole('link', { name: '在 Google 日曆打開' })
        ).toHaveAttribute(
          'href',
          `https://calendar.google.com/calendar/r${day}`
        );
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth
        )
      ).toBe(0);
      // 處理完的那一句也寫出是哪一天。
      await page
        .locator('[data-candidate-id="cand_days"]')
        .getByRole('button', { name: '標記已處理' })
        .click();
      const dialog = page.getByRole('dialog');
      await expect(dialog).toContainText('9月11日（三）–9月13日（五）整天');
      await dialog.getByRole('button', { name: '標記已處理' }).click();
      await expect(
        page.getByText('已處理這一筆 9月11日（三）–9月13日（五）整天。')
      ).toBeVisible();
    });

  test('只有一筆時說明不寫排序；手機上說明不把一個詞拆成兩行', async ({
    page
  }) => {
    const lead = page.locator('[data-lead]');
    // 每一行的字：同一個 top 的算一行。
    const lines = () =>
      lead.evaluate((node) => {
        const found: { top: number; text: string }[] = [];
        const texts = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
        for (let text = texts.nextNode(); text; text = texts.nextNode())
          for (let at = 0; at < text.textContent!.length; at += 1) {
            const range = document.createRange();
            range.setStart(text, at);
            range.setEnd(text, at + 1);
            const { top } = range.getBoundingClientRect();
            const line = found.at(-1);
            if (line && Math.abs(line.top - top) < 8)
              line.text += text.textContent![at];
            else found.push({ top, text: text.textContent![at]! });
          }
        return found.map(({ text }) => text.trim());
      });
    await mockReview(page);
    await page.goto('/staff?calendarPilot=1');
    await expect(lead).toHaveText(
      '9 筆要確認，照日期排。Google 已經改了，診所等確認後才改。'
    );
    for (const width of [320, 375, 390]) {
      await page.setViewportSize({ width, height: 812 });
      const shown = await lines();
      expect(shown.length, `${width}`).toBeGreaterThan(1);
      // 換行只在標點後面。
      for (const line of shown) expect(line, `${width}`).toMatch(/[，。]$/u);
      // 兩句各自從新的一行開始。
      expect(shown[0], `${width}`).toMatch(/^9 筆要確認，照日期排。$/u);
    }

    await mockReview(page, {
      candidatesGet: async (_count, route) => {
        await route.fulfill({ json: reviewCandidates().slice(0, 1) });
        return true;
      }
    });
    await page.reload();
    await expect(lead).toHaveText(
      '1 筆要確認。Google 已經改了，診所等確認後才改。'
    );
  });

  test('after a decision the title of the next card has the focus, also when an earlier one arrived meanwhile', async ({
    page
  }) => {
    await page.setViewportSize({ width: 390, height: 664 });
    const state = await mockReview(page);
    await page.goto('/staff?calendarPilot=1');
    // Read in with the next answer; its date puts it above everything else.
    state.candidates.push({
      ...REVIEW_BASE,
      candidateId: 'cand_new_020',
      kind: 'create_block',
      status: 'pending',
      displayLabel: '忙碌：其他',
      ...slot(2, 3),
      before: null
    });
    await card(page, '忙碌：教育訓練')
      .getByRole('button', { name: '新增忙碌時段', exact: true })
      .click();
    await confirmBusy(page);
    await expect(
      page.locator('[data-candidate-id="cand_new_020"]')
    ).toHaveCount(1);
    const title = card(page, '忙碌：休假').locator('strong');
    await expect(title).toBeFocused();
    await settledScroll(page);
    await expect(title).toBeInViewport({ ratio: 1 });
    // The pointer still rests where the decided card was: the choice that moved
    // under it must not grow a dark frame, which reads as a recommendation.
    const frames = await card(page, '忙碌：休假')
      .getByRole('button')
      .evaluateAll((nodes) =>
        nodes.map((node) => getComputedStyle(node).borderTopColor)
      );
    await card(page, '忙碌：休假').getByRole('button').first().hover();
    expect(
      await card(page, '忙碌：休假')
        .getByRole('button')
        .evaluateAll((nodes) =>
          nodes.map((node) => getComputedStyle(node).borderTopColor)
        )
    ).toEqual([frames[1], frames[1]]);
    // Tab goes to the first choice: no button looked chosen before that.
    await page.keyboard.press('Tab');
    await expect(
      card(page, '忙碌：休假').getByRole('button').first()
    ).toBeFocused();
  });

  for (const width of [320, 390, 1280])
    test(`a title never breaks inside the quoted booking or its marked words at ${width}px`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await mockReview(page);
      await page.goto('/staff?calendarPilot=1');
      await expect(page.locator('[data-candidates] > li')).toHaveCount(9);
      const broken = await page
        .locator('[data-candidates] strong')
        .evaluateAll((titles) =>
          titles.flatMap((title) => {
            const text = title.textContent ?? '';
            const nodes: { node: Text; from: number }[] = [];
            const walk = document.createTreeWalker(title, NodeFilter.SHOW_TEXT);
            for (let at = 0; walk.nextNode() !== null;) {
              const node = walk.currentNode as Text;
              nodes.push({ node, from: at });
              at += node.length;
            }
            const topOf = (index: number) => {
              const { node, from } = nodes.findLast(
                (item) => item.from <= index
              )!;
              const range = document.createRange();
              range.setStart(node, index - from);
              range.setEnd(node, index - from + 1);
              return Math.round(range.getBoundingClientRect().top);
            };
            return [
              /「[^」]+」/u.exec(text)?.[0],
              title.querySelector('mark')!.textContent
            ].filter((piece) => {
              if (piece === undefined) return false;
              const start = text.indexOf(piece);
              return topOf(start) !== topOf(start + piece.length - 1);
            });
          })
        );
      expect(broken).toEqual([]);
    });

  test('補上資料 on a phone: one title row, even spacing, and every field whole above the send button', async ({
    page
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const state = await mockReview(page);
    state.candidates.push({
      ...REVIEW_BASE,
      candidateId: 'cand_inv_011',
      kind: 'invalid_format',
      status: 'pending',
      displayLabel: '格式需修正',
      startsAt: null,
      endsAt: null,
      before: null
    });
    await page.goto('/staff?calendarPilot=1');
    for (const kind of ['預約', '忙碌']) {
      const dialog =
        kind === '預約'
          ? await openCorrection(page)
          : await openSteps(page, '忙碌');
      await expect(dialog).toBeVisible();
      const shape = await dialog.evaluate((node) => {
        const box = (target: Element) => target.getBoundingClientRect();
        const middle = (target: Element) =>
          (box(target).top + box(target).bottom) / 2;
        const send = box(node.querySelector('.cp-correction-send')!).top;
        // 忙碌的步驟單沒有往 Google 日曆的按鈕：卡片上那一顆已經看過標題了。
        const note = node.querySelector('.cp-correction > .cp-subtle');
        const words = document.createRange();
        words.selectNode(note?.firstChild ?? node.firstChild!);
        const open = note && box(note.querySelector('a')!);
        return {
          title: Math.round(
            Math.abs(
              middle(node.querySelector('h2')!) -
                middle(node.querySelector('.cp-correction > .cp-row button')!)
            )
          ),
          // The way to Google Calendar keeps clear of the words before it.
          note:
            open === null ||
            open.top - words.getBoundingClientRect().bottom >= 8 ||
            open.left - words.getBoundingClientRect().right >= 8,
          cut: [...node.querySelectorAll('select, input:not([type=radio])')]
            .filter((field) => (field as HTMLElement).offsetParent !== null)
            .filter((field) => box(field).bottom > send)
            .map((field) => field.getAttribute('name')),
          gaps: [
            ...new Set(
              [...node.querySelectorAll('.cp-form label')]
                .filter((label) => label.offsetParent !== null)
                .map((label) => {
                  const text = document.createRange();
                  text.selectNode(label.firstChild!);
                  return Math.round(
                    box(label.querySelector('select, input')!).top -
                      text.getBoundingClientRect().bottom
                  );
                })
            )
          ].filter((gap) => gap < 7)
        };
      });
      expect(shape, kind).toEqual({ title: 0, note: true, cut: [], gaps: [] });
      await dialog.getByRole('button', { name: '關閉' }).click();
    }
  });
});

// 2026-12-26 第五輪：處理完的那一格先留著結果，下面的卡不動，收起的瞬間也按不到別人。
test.describe('CAL-PILOT a decided place keeps its result', () => {
  test.beforeEach(async ({ page }) => {
    await suppressDailyNotice(page);
    await page.addInitScript((role) => {
      if (sessionStorage.getItem('calPilotCsrf') === null)
        sessionStorage.setItem('calPilotCsrf', 'csrf_test_token');
      sessionStorage.setItem('calPilotRole', role);
    }, calendarBookingRole);
    // 時間由測試往前撥，不必真的等。
    await page.clock.install({ time: new Date('2030-09-01T02:00:00.000Z') });
  });

  const place = (page: import('@playwright/test').Page) =>
    page.locator('[data-candidates] > li:not([data-candidate-id])');
  const top = async (target: ReturnType<typeof card>) =>
    (await target.boundingBox())!.y;
  const add = (target: ReturnType<typeof card>) =>
    target.getByRole('button', { name: '新增忙碌時段', exact: true });
  /** 整張卡放到畫面中間：上緣捲出畫面時，瀏覽器自己會讓下面的卡不動。 */
  const centre = async (
    page: import('@playwright/test').Page,
    target: ReturnType<typeof card>
  ) => {
    await target.evaluate((node) =>
      node.scrollIntoView({ block: 'center', behavior: 'instant' })
    );
    await settledScroll(page);
  };
  /** 按在按鈕正中間，回傳那一點。 */
  const clickCentre = async (
    page: import('@playwright/test').Page,
    button: ReturnType<typeof card>
  ) => {
    // 整顆在畫面裡、沒被底部分頁列蓋住就不捲。不用 `scrollIntoViewIfNeeded()`：它自己還會先
    // 等按鈕兩格不動，在 CI 慢的 WebKit 上一次要一秒多，而下面本來就會等它停好。
    await button.evaluate((node) => {
      const { top, bottom, left, width } = node.getBoundingClientRect();
      const seen = [top + 1, bottom - 1].every((y) =>
        node.contains(document.elementFromPoint(left + width / 2, y))
      );
      if (!seen) node.scrollIntoView({ block: 'center', behavior: 'instant' });
    });
    // 時間停著，頁面的動畫格不會走，不能用 `settledScroll`：連兩次量到同一個位置就是停好了。
    let at = '';
    await expect
      .poll(
        async () => {
          const was = at;
          at = JSON.stringify(await button.boundingBox());
          return at !== 'null' && at === was;
        },
        { intervals: [50] }
      )
      .toBe(true);
    const box = (await button.boundingBox())!;
    const point = [box.x + box.width / 2, box.y + box.height / 2] as const;
    await page.mouse.click(...point);
    await confirmBusy(page);
    return point;
  };
  /**
   * 按下去，等結果寫在原位。按之前就停住時間，之後只由測試往前撥：機器慢的時候，留的位置才不會
   * 自己先收起來（4 秒就收）。
   */
  const decide = async (
    page: import('@playwright/test').Page,
    button: ReturnType<typeof card>,
    places = 1
  ) => {
    if (places === 1)
      await page.clock.pauseAt(
        (await page.evaluate(() => Date.now())) + 20_000
      );
    const point = await clickCentre(page, button);
    // 回答走真的時間，頁面收到以後撥 1 毫秒就會畫：每次只撥這麼多，等再久也不會撥到 4 秒。
    await expect
      .poll(
        async () => {
          await page.clock.runFor(1);
          return place(page).count();
        },
        { intervals: [50] }
      )
      .toBe(places);
    await page.clock.runFor(100);
    return point;
  };
  const underPoint = (
    page: import('@playwright/test').Page,
    [x, y]: readonly [number, number]
  ) =>
    page.evaluate(
      ([left, down]) =>
        document
          .elementFromPoint(left!, down!)
          ?.closest('button')
          ?.closest('[data-candidate-id]')
          ?.getAttribute('data-candidate-id') ?? null,
      [x, y]
    );

  for (const viewport of [
    { width: 390, height: 664 },
    { width: 1280, height: 800 }
  ])
    test(`no other card moves under the finger, and the result is written once in that place at ${viewport.width}px`, async ({
      page
    }) => {
      await page.setViewportSize(viewport);
      await mockReview(page);
      await page.goto('/staff?calendarPilot=1');
      const decided = card(page, '忙碌：教育訓練');
      const next = card(page, '忙碌：休假');
      await centre(page, decided);
      const [was, below] = [await top(decided), await top(next)];
      // 狀態列寫了幾次字：報讀器就唸幾次。
      await page.evaluate(() => {
        const said: string[] = [];
        Object.assign(window, { said });
        new MutationObserver(() => {
          const text =
            document.querySelector('[data-status-line]')!.textContent;
          if (text) said.push(text);
        }).observe(document.querySelector('[data-status-line]')!, {
          childList: true
        });
      });
      const point = await decide(page, add(decided));
      const result = '已新增忙碌時段 9月10日（二）11:00–11:30。';
      await expect(place(page)).toHaveText([result]);
      expect(Math.abs((await top(place(page))) - was)).toBeLessThanOrEqual(1);
      expect(Math.abs((await top(next)) - below)).toBeLessThanOrEqual(1);
      expect(await underPoint(page, point)).toBeNull();
      await expect(next.locator('strong')).toBeFocused();
      // 上面那一條這時只給報讀器：同一句話看得到的只有一處。
      await expect(page.getByRole('status')).toHaveText(result);
      await expect(page.getByRole('status')).not.toHaveAttribute('data-tone');
      await expect(place(page).locator('[role], [aria-live]')).toHaveCount(0);

      await page.mouse.move(1, 1);
      await page.clock.runFor(8_000);
      await expect(place(page)).toHaveCount(0);
      // 收起和上面那一條出現是同一刻：等版面定下來再量。
      await expect
        .poll(async () => Math.abs((await top(next)) - was))
        .toBeLessThanOrEqual(1);
      // 收起之後結果留在上面那一條，捲到下方也黏在畫面上緣；焦點還在下一張卡。
      await expect(page.getByRole('status')).toHaveAttribute(
        'data-tone',
        'info'
      );
      await expect(page.getByRole('status')).toBeInViewport();
      await expect(next.locator('strong')).toBeFocused();
      expect(
        await page.evaluate(
          (text) =>
            (window as unknown as { said: string[] }).said.filter(
              (line) => line === text
            ),
          result
        )
      ).toEqual([result]);
    });

  // 1280 寬時字比那一塊的正中央高 9px：段落下面多一段留白。
  for (const [width, big] of [
    [390, false],
    [390, true],
    [1280, false]
  ] as const)
    test(`the kept result sits in the middle of its place at ${width}px${big ? ' with doubled text' : ''}`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await mockReview(page);
      await page.goto('/staff?calendarPilot=1');
      const decided = card(page, '忙碌：教育訓練');
      await expect(decided).toBeVisible();
      if (big) await doubleText(page);
      await decide(page, add(decided));
      await expect(place(page)).toHaveText([
        '已新增忙碌時段 9月10日（二）11:00–11:30。'
      ]);
      const [across, down] = await place(page).evaluate((node) => {
        const words = document.createRange();
        words.selectNodeContents(node);
        const [box, text] = [node, words].map((one) =>
          one.getBoundingClientRect()
        );
        return [
          (text.left + text.right - box.left - box.right) / 2,
          (text.top + text.bottom - box.top - box.bottom) / 2
        ];
      });
      expect(Math.abs(across)).toBeLessThanOrEqual(2);
      expect(Math.abs(down)).toBeLessThanOrEqual(1);
    });

  // 有的瀏覽器上方內容變高時會自己捲回來，有的不會（iPhone）：關掉它，量的才是版面本身。
  for (const width of [320, 390])
    test(`the kept result takes the lead’s place without pushing the list, without scroll anchoring, at ${width}px`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 664 });
      await mockReview(page);
      await page.goto('/staff?calendarPilot=1');
      await expect(page.locator('.cp-lead')).toBeVisible();
      await page.evaluate(() => {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync('* { overflow-anchor: none !important; }');
        document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
      });
      const decided = card(page, '忙碌：教育訓練');
      const next = card(page, '忙碌：休假');
      await centre(page, decided);
      const was = await top(decided);
      await decide(page, add(decided));
      await page.mouse.move(1, 1);
      await page.clock.runFor(8_000);
      await expect(place(page)).toHaveCount(0);
      await expect(page.getByRole('status')).toHaveAttribute(
        'data-tone',
        'info'
      );
      await expect
        .poll(async () => Math.abs((await top(next)) - was))
        .toBeLessThanOrEqual(1);
      // 同樣長的一句話，兩邊要一樣高：差的那一點就是清單會動的距離。
      const [lead, line] = await page.evaluate(() => {
        const both = [
          document.querySelector<HTMLElement>('.cp-lead')!,
          document.querySelector<HTMLElement>('[data-status-line]')!
        ];
        for (const node of both) {
          // Safari 上說明句整句不拆、狀態列照一般換行：斷行一樣，量的才是框與內距。
          node.style.cssText =
            'padding-inline: 0; border-inline-width: 0; word-break: normal';
          node.style.fontWeight = '400';
          node.textContent = '已新增忙碌時段九月十日。'.repeat(4);
        }
        return both.map((node) => node.getBoundingClientRect().height);
      });
      expect(line).toBe(lead);
    });

  // 結果疊在說明句的位置、不佔高度：結果比說明句多折一行時（480 到 680 寬、文字 200%），
  // 以前會把清單往下推一到五行。
  for (const [width, big] of [
    [320, false],
    [390, false],
    [560, false],
    [680, false],
    [1280, false],
    [320, true],
    [390, true],
    [768, true]
  ] as const)
    test(`a longer result does not push the list at ${width}px${big ? ' with doubled text' : ''}`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await mockReview(page);
      await page.goto('/staff?calendarPilot=1');
      await expect(page.locator('.cp-lead')).toBeVisible();
      if (big) await doubleText(page);
      const measured = await page.evaluate(async () => {
        const settled = () =>
          new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve))
          );
        const line = document.querySelector<HTMLElement>('[data-status-line]')!;
        const first = document.querySelector('[data-candidates] > *')!;
        const at = () => first.getBoundingClientRect().top + window.scrollY;
        await settled();
        const from = at();
        const seen = [];
        for (const text of [
          '已讀取最新的清單。',
          '測試患者 17 初診 止鼾已改到 12月10日（四）11:00–11:30。',
          '預約已建立。請先按「標記已處理」，最後再到 Google 日曆刪掉原本那一格。'
        ]) {
          line.dataset.tone = 'info';
          line.textContent = text;
          await settled();
          // 結果的字不蓋到第一張卡的字。
          const words = document.createRange();
          words.selectNodeContents(first.querySelector('strong')!);
          seen.push({
            moved: Math.abs(at() - from),
            clear:
              words.getBoundingClientRect().top >=
              line.getBoundingClientRect().bottom - 1
          });
        }
        return seen;
      });
      for (const { moved, clear } of measured) {
        expect(moved).toBeLessThanOrEqual(1);
        expect(clear).toBe(true);
      }
    });

  // 原位的結果收起後，上面那一條還在原本的位置、沒有黏住：以前仍當成蓋住下一張卡，頁面往上捲 7px。
  // 畫面夠高，那一條才會留在原位；矮的畫面放大文字時它真的黏在上緣，見下一條。
  for (const [width, height, big] of [
    [430, 500, false],
    [390, 1400, true]
  ] as const)
    test(`the last card stays put when the result shows up in place, at ${width}px${big ? ' with doubled text' : ''}`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height });
      const state = await mockReview(page);
      state.candidates = state.candidates.filter(({ candidateId }) =>
        ['cand_blk_003', 'cand_blk_004'].includes(String(candidateId))
      );
      await page.goto('/staff?calendarPilot=1');
      const decided = card(page, '忙碌：教育訓練');
      const next = card(page, '忙碌：休假');
      await expect(next).toBeVisible();
      if (big) await doubleText(page);
      await decide(page, add(decided));
      await page.mouse.move(1, 1);
      // 每次捲動都記下來：收起那一格之後，頁面不該自己再捲。
      await page.evaluate(() => {
        const seen: number[] = [];
        (window as unknown as { nudges: number[] }).nudges = seen;
        const scrollBy = window.scrollBy.bind(window);
        window.scrollBy = ((options: ScrollToOptions) => {
          if (options.top) seen.push(options.top);
          scrollBy(options);
        }) as typeof window.scrollBy;
      });
      await page.clock.runFor(8_000);
      await expect(place(page)).toHaveCount(0);
      await expect(next.locator('strong')).toBeFocused();
      // 量捲動要等畫面自己走幾格。
      await page.clock.resume();
      await settledScroll(page);
      expect(
        await page.evaluate(() => [
          (window as unknown as { nudges: number[] }).nudges,
          document.querySelector('[data-status-line]')!.getBoundingClientRect()
            .top > 1
        ])
      ).toEqual([[], true]);
    });

  // 真的黏住、蓋到下一張卡的標題時，照樣要讓開。
  test('a stuck result still makes room for the next title, at 390px with doubled text', async ({
    page
  }) => {
    await page.setViewportSize({ width: 390, height: 500 });
    const state = await mockReview(page);
    state.candidates = state.candidates.filter(({ candidateId }) =>
      ['cand_blk_003', 'cand_blk_004'].includes(String(candidateId))
    );
    await page.goto('/staff?calendarPilot=1');
    const next = card(page, '忙碌：休假');
    await expect(next).toBeVisible();
    await doubleText(page);
    await decide(page, add(card(page, '忙碌：教育訓練')));
    await page.mouse.move(1, 1);
    await page.clock.runFor(8_000);
    await expect(place(page)).toHaveCount(0);
    const title = next.locator('strong');
    await expect(title).toBeFocused();
    await expect(title).toBeInViewport({ ratio: 1 });
    await expect
      .poll(async () => {
        const line = (await page.getByRole('status').boundingBox())!;
        return (await title.boundingBox())!.y - line.y - line.height;
      })
      .toBeGreaterThanOrEqual(0);
  });

  // 清單上方多一段「還有 N 筆沒有列出來」：結果比說明句高時，不蓋到提示的框和字。
  for (const [width, big] of [
    [390, false],
    [320, true],
    [390, true]
  ] as const)
    test(`a result does not cover the notice above the list at ${width}px${big ? ' with doubled text' : ''}`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 800 });
      const state = await mockReview(page, {
        statusGet: async (_, route) => {
          await route.fulfill({
            json: {
              health: 'healthy',
              activeSource: null,
              lastSuccessfulSyncAt: '2030-09-01T01:59:00.000Z',
              nextScheduledSyncAt: null,
              pendingCandidateCount: state.candidates.length + 3,
              conflictCount: 0,
              expiresAt: '2030-09-30T00:00:00.000Z'
            }
          });
          return true;
        }
      });
      await page.goto('/staff?calendarPilot=1');
      const notice = page.locator('.cp-review > .cp-alert');
      await expect(notice).toContainText('筆沒有列出來');
      if (big) await doubleText(page);
      for (const text of [
        '已讀取最新的清單。',
        '測試患者 17 初診 止鼾已改到 12月10日（四）11:00–11:30。',
        '預約已建立，但清單暫時無法重新讀取。請先按「標記已處理」，最後再到 Google 日曆刪掉原本那一格。'
      ])
        expect(
          await notice.evaluate(async (node, words) => {
            const line =
              document.querySelector<HTMLElement>('[data-status-line]')!;
            line.dataset.tone = 'info';
            line.textContent = words;
            await new Promise((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(resolve))
            );
            return (
              node.getBoundingClientRect().top -
              line.getBoundingClientRect().bottom
            );
          }, text),
          text
        ).toBeGreaterThanOrEqual(0);
    });

  // 工作臺的聚焦監聽等下一個畫面才量，這時按鈕可能已經隨清單重畫換掉、那一條又藏著：
  // 兩邊都量到 0，頁面就自己往上捲 8px，下面的卡跑到手指下（WebKit 上偶爾發生）。
  test('a button replaced right after it gets the focus does not scroll the page', async ({
    page
  }) => {
    await page.setViewportSize({ width: 390, height: 664 });
    await mockReview(page);
    await page.goto('/staff?calendarPilot=1');
    const decided = card(page, '忙碌：教育訓練');
    await centre(page, decided);
    const scrolled = await add(decided).evaluate(async (button) => {
      const from = window.scrollY;
      for (let round = 0; round < 5; round += 1) {
        const own = button.cloneNode(true) as HTMLElement;
        button.after(own);
        own.focus({ preventScroll: true });
        own.remove();
        await new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve))
        );
      }
      return window.scrollY - from;
    });
    expect(scrolled).toBe(0);
  });

  test('the moment the place closes, a press there reaches nobody’s decision, also with reduced motion', async ({
    page
  }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.setViewportSize({ width: 390, height: 664 });
    const state = await mockReview(page);
    await page.goto('/staff?calendarPilot=1');
    const decided = card(page, '忙碌：教育訓練');
    await centre(page, decided);
    const point = await decide(page, add(decided));
    for (let step = 0; (await place(page).count()) > 0; step += 1) {
      expect(step).toBeLessThan(100);
      await page.clock.runFor(100);
    }
    // 休假那張已經補到手指下，但這時按下去不算。
    await page.mouse.click(...point);
    await page.clock.runFor(100);
    expect(state.decisions).toHaveLength(1);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.clock.runFor(1_000);
    expect(await underPoint(page, point)).toBe('cand_blk_004');
    await page.mouse.click(...point);
    await confirmBusy(page);
    await expect.poll(() => state.decisions.length).toBe(2);
  });

  test('the place waits while a finger is down, the pointer moves or the keyboard is in the list', async ({
    page
  }) => {
    await mockReview(page);
    await page.goto('/staff?calendarPilot=1');
    await decide(page, add(card(page, '忙碌：教育訓練')));
    const next = card(page, '忙碌：休假');
    await next.scrollIntoViewIfNeeded();
    const title = (await next.locator('strong').boundingBox())!;
    await page.mouse.move(title.x + 5, title.y + 5);
    await page.mouse.down();
    await page.clock.runFor(20_000);
    await expect(place(page)).toHaveCount(1);
    await page.mouse.up();
    // 鍵盤走到下面那張卡：等它離開清單。
    await page.keyboard.press('Tab');
    await expect(add(next)).toBeFocused();
    await page.clock.runFor(20_000);
    await expect(place(page)).toHaveCount(1);
    await expect(add(next)).toBeFocused();
    await page.mouse.move(1, 1);
    await page.clock.runFor(8_000);
    await expect(place(page)).toHaveCount(0);
    await expect(add(next)).toBeFocused();
  });

  test('several in a row need no waiting: every card stays where it was', async ({
    page
  }) => {
    await page.setViewportSize({ width: 1280, height: 1400 });
    const state = await mockReview(page);
    await page.goto('/staff?calendarPilot=1');
    const last = card(page, '忙碌：其他');
    await expect(last).toBeVisible();
    const was = await top(last);
    for (const [index, label] of [
      '忙碌：會議',
      '忙碌：教育訓練',
      '忙碌：休假'
    ].entries()) {
      await decide(page, add(card(page, label)), index + 1);
      expect(Math.abs((await top(last)) - was)).toBeLessThanOrEqual(1);
    }
    await expect(place(page)).toHaveText([
      '已新增忙碌時段 9月4日（三）09:00–09:30。',
      '已新增忙碌時段 9月10日（二）11:00–11:30。',
      '已新增忙碌時段 9月11日（三）11:00–11:30。'
    ]);
    expect(state.decisions).toHaveLength(3);
    // 換篩選就是重新看清單：不留空格。
    await page.getByRole('button', { name: /^忙碌 / }).click();
    await expect(place(page)).toHaveCount(0);
  });

  test('a card that is gone because someone else handled it keeps its place too', async ({
    page
  }) => {
    const state = await mockReview(page, {
      decide: async ({ candidateId }, route) => {
        state.candidates = state.candidates.filter(
          (candidate) => candidate.candidateId !== candidateId
        );
        await route.fulfill({ status: 409, json: {} });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    const next = card(page, '忙碌：休假');
    const below = await top(next);
    const point = await decide(page, add(card(page, '忙碌：教育訓練')));
    await expect(place(page)).toContainText('這筆剛被別人處理或更新過');
    await expect(place(page)).toHaveAttribute('data-tone', 'error');
    expect(await underPoint(page, point)).toBeNull();
    expect(Math.abs((await top(next)) - below)).toBeLessThanOrEqual(1);
  });

  test('a card that is gone because its event was deleted says so', async ({
    page
  }) => {
    const state = await mockReview(page, {
      decide: async ({ candidateId }, route) => {
        state.candidates = state.candidates.filter(
          (candidate) => candidate.candidateId !== candidateId
        );
        await route.fulfill({
          status: 409,
          json: {
            error: {
              code: 'CONFLICT',
              message: '這一格在 Google 日曆上已經刪掉了。',
              reason: 'CALENDAR_TAKEOVER_NOT_AVAILABLE'
            }
          }
        });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    await decide(page, add(card(page, '忙碌：教育訓練')));
    await expect(place(page)).toHaveText(
      '這一格在 Google 日曆上已經刪掉了。資料沒有變。'
    );
    await expect(place(page)).toHaveAttribute('data-tone', 'error');
  });
});

// 2026-12-26 第五輪：不看錯哪一天、哪一筆，手機按過不變灰，欄位對齊。
test.describe('CAL-PILOT nothing is mistaken for something else', () => {
  test.beforeEach(async ({ page }) => {
    await suppressDailyNotice(page);
    await page.addInitScript((role) => {
      if (sessionStorage.getItem('calPilotCsrf') === null)
        sessionStorage.setItem('calPilotCsrf', 'csrf_test_token');
      sessionStorage.setItem('calPilotRole', role);
    }, calendarBookingRole);
  });

  const weight = (target: ReturnType<typeof card>, text: string) =>
    target
      .locator('.cp-diff')
      .getByText(text)
      .first()
      .evaluate((node) => Number(getComputedStyle(node).fontWeight));

  test('another day stands out on both sides; another time on the same day does not', async ({
    page
  }) => {
    await mockReview(page);
    await page.goto('/staff?calendarPilot=1');
    const moved = card(page, '測試患者 17 初診 止鼾');
    const sameDay = card(page, '測試患者 19 初診 止鼾');
    const plain = await weight(sameDay, '9月12日');
    expect(await weight(moved, '9月8日')).toBeGreaterThan(plain);
    expect(await weight(moved, '9月9日')).toBeGreaterThan(plain);
    await expect(moved.locator('mark')).toHaveText('被改了');
  });

  test('the confirmation says in words which side changes from when to when and which stays, as two fixed rows of one type size, and the box is no wider than it needs', async ({
    page
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockReview(page);
    await page.goto('/staff?calendarPilot=1');
    for (const [title, name, clinic, google] of [
      [
        '測試患者 17 初診 止鼾',
        '保留診所的時間',
        '診所 不變',
        'Google 日曆 9月9日（一）10:00 → 改成9月8日（日）14:00'
      ],
      [
        '測試患者 19 初診 止鼾',
        '採用 Google 的時間',
        '診所 9月12日（四）13:00 → 改成9月12日（四）10:00',
        'Google 日曆 不變'
      ]
    ] as const) {
      const target = card(page, title);
      await target.getByRole('button', { name }).click();
      const dialog = page.getByRole('dialog', { name: `${name}？` });
      await expect(dialog.locator('p').first()).toContainText(title);
      // 診所一列、Google 日曆一列，順序不換：會變的寫「原本 → 改成」，另一邊寫不變。箭頭
      // 只給看的，報讀器聽到「改成」。
      const rows = dialog.locator('.cp-plan');
      await expect(rows).toHaveText([clinic, google]);
      await expect(rows.locator('[aria-hidden="true"]')).toHaveText('→\u00a0');
      // 同一種字級，兩列的時間從同一條線開始。
      const cells = await rows.evaluateAll((all) =>
        all.map((one) => ({
          left: one.lastElementChild!.getBoundingClientRect().left,
          sizes: [...one.querySelectorAll('*')].map(
            (part) => getComputedStyle(part).fontSize
          )
        }))
      );
      expect(new Set(cells.map(({ left }) => left)).size).toBe(1);
      expect(new Set(cells.flatMap(({ sizes }) => sizes)).size).toBe(1);
      // 按鈕撐滿：右邊不空一大塊。
      const box = (await dialog.boundingBox())!;
      const go = (await dialog.getByRole('button', { name }).boundingBox())!;
      expect(box.x + box.width - (go.x + go.width)).toBeLessThanOrEqual(40);
      expect(box.width).toBeLessThan(560);
      await page.keyboard.press('Escape');
    }
  });

  for (const width of [390, 375, 320])
    test(`改時間的確認框：舊時間灰細，新時間粗黑在下一行，箭頭跟著新時間（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await mockReview(page);
      await page.goto('/staff?calendarPilot=1');
      for (const [title, name] of [
        ['測試患者 17 初診 止鼾', '保留診所的時間'],
        ['測試患者 19 初診 止鼾', '採用 Google 的時間']
      ] as const) {
        await card(page, title).getByRole('button', { name }).click();
        const dialog = page.getByRole('dialog', { name: `${name}？` });
        const change = dialog.locator('.cp-plan').filter({ hasText: '→' });
        const found = await change.evaluate((row) => {
          const [was, next] = [...row.lastElementChild!.children] as [
            HTMLElement,
            HTMLElement
          ];
          const arrow = next.querySelector('[aria-hidden]')!;
          const text = document
            .createTreeWalker(arrow, NodeFilter.SHOW_TEXT)
            .nextNode()!;
          const range = document.createRange();
          range.selectNode(text);
          // 箭頭後面第一個看得到的字：日期。
          const date = [...next.querySelectorAll('span')].find(
            (one) =>
              !one.children.length &&
              one !== arrow &&
              !one.matches('.cp-sr') &&
              one.textContent
          );
          const after = document.createRange();
          after.selectNodeContents(date ?? arrow.parentElement!);
          const weight = (node: Element) =>
            Number(getComputedStyle(node).fontWeight);
          return {
            arrow: range.getBoundingClientRect().toJSON() as DOMRect,
            date: [...after.getClientRects()].at(-1)!.toJSON() as DOMRect,
            wasBottom: was.getBoundingClientRect().bottom,
            nextTop: next.getBoundingClientRect().top,
            weights: [weight(was), weight(next)],
            colours: [getComputedStyle(was).color, getComputedStyle(next).color]
          };
        });
        expect(found.nextTop).toBeGreaterThanOrEqual(found.wasBottom - 1);
        // 同一行：箭頭的中線落在日期那一行裡，日期在它右邊。
        const middle = found.arrow.y + found.arrow.height / 2;
        expect(middle).toBeGreaterThan(found.date.y);
        expect(middle).toBeLessThan(found.date.y + found.date.height);
        expect(found.date.x + found.date.width).toBeGreaterThan(
          found.arrow.x + found.arrow.width + 40
        );
        expect(found.weights[0]).toBeLessThan(500);
        expect(found.weights[1]).toBeGreaterThanOrEqual(700);
        expect(found.colours[0]).not.toBe(found.colours[1]);
        for (const theme of ['light', 'warm', 'dark'] as const) {
          await page.evaluate((value) => {
            document.documentElement.dataset['theme'] = value;
          }, theme);
          // 換主題與視窗打開都有過場：等它停下來才量。
          const was = change.locator('> :last-child > :first-child');
          await expect(was).toBeVisible();
          await settle(page);
          expect(
            await paintedContrast(page, was),
            theme
          ).toBeGreaterThanOrEqual(4.5);
        }
        await page.emulateMedia({ forcedColors: 'active' });
        // 強制高對比：顏色換成系統色，粗細與位置照樣分得出新舊。
        const seen = await change
          .locator('> :last-child > *')
          .evaluateAll((all) =>
            all.map((one) => {
              const style = getComputedStyle(one);
              return [style.color, style.fontWeight];
            })
          );
        expect(seen[0]![1]).not.toBe(seen[1]![1]);
        await page.emulateMedia({ forcedColors: 'none' });
        await page.keyboard.press('Escape');
      }
    });

  for (const width of [390, 375, 320])
    test(`文字 200%、${width}px：確認框捲得到兩顆按鈕，還沒捲到底時下緣有影子`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 667 });
      await mockReview(page);
      await page.goto('/staff?calendarPilot=1');
      const target = card(page, '測試患者 17 初診 止鼾');
      await expect(target).toBeVisible();
      await doubleText(page);
      for (const name of ['保留診所的時間', '採用 Google 的時間']) {
        await target.getByRole('button', { name }).click();
        const dialog = page.getByRole('dialog', { name: `${name}？` });
        // 最下面一條的顏色：捲到底時是框的底色，還有內容時比較深。
        const edge = async () => {
          const box = (await dialog.boundingBox())!;
          const shot = await page.screenshot({
            clip: {
              x: box.x + box.width / 2,
              y: box.y + box.height - 3,
              width: 1,
              height: 1
            }
          });
          return page.evaluate(
            async (bytes) => {
              const image = await createImageBitmap(
                new Blob([new Uint8Array(bytes)])
              );
              const canvas = new OffscreenCanvas(1, 1);
              const context = canvas.getContext('2d')!;
              context.drawImage(image, 0, 0);
              return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3);
            },
            [...shot]
          );
        };
        await expect
          .poll(() => dialog.evaluate((node) => node.scrollTop))
          .toBe(0);
        const room = await dialog.evaluate(
          (node) => node.scrollHeight - node.clientHeight
        );
        await dialog.evaluate((node) =>
          Promise.all(node.getAnimations().map(({ finished }) => finished))
        );
        const start = await edge();
        await dialog.evaluate((node) => node.scrollTo(0, node.scrollHeight));
        for (const label of ['先不要', name])
          await expect(
            dialog.getByRole('button', { name: label })
          ).toBeInViewport({ ratio: 1 });
        const end = await edge();
        const darker = end.reduce((sum, at, i) => sum + at - start[i]!, 0);
        expect(room).toBeGreaterThan(24);
        expect(darker).toBeGreaterThan(45);
        await page.keyboard.press('Escape');
      }
    });

  // Google 改成整天、或讀不到幾點：伺服器沒有時間可以採用，一定拒絕。
  for (const [what, extra] of [
    ['待確認', { kind: 'update_appointment', status: 'pending' }],
    ['兩邊都改過', { kind: 'conflict', status: 'conflict' }]
  ] as const)
    test(`門診預約在 Google 沒有寫幾點（${what}）：不給「採用」，說明原因與去哪裡改`, async ({
      page
    }) => {
      const state = await mockReview(page, {
        candidatesGet: async (count, route) => {
          await route.fulfill({
            json:
              count > 1
                ? []
                : [
                    {
                      ...REVIEW_BASE,
                      ...extra,
                      candidateId: 'cand_allday_001',
                      displayLabel: '診所預約',
                      appointmentId: 'apt_allday_001',
                      appointmentPatientName: '王小明',
                      startsAt: null,
                      endsAt: null,
                      before: {
                        kind: 'appointment',
                        displayLabel: '診所預約',
                        ...slot(8, 2)
                      }
                    }
                  ]
          });
          return true;
        }
      });
      await page.goto('/staff?calendarPilot=1');
      const item = card(page, '王小明');
      await expect(item.getByRole('button')).toHaveText([
        '診所 9月8日（日）10:00 保留診所的時間'
      ]);
      await expect(item.locator('.cp-diff')).toContainText('讀不到時間');
      await expect(item.locator('.cp-detail')).toHaveText(
        'Google 上沒有寫幾點。要改時間請到工作臺改期。'
      );
      await item.getByRole('button').click();
      await page
        .getByRole('dialog', { name: '保留診所的時間？' })
        .getByRole('button', { name: '保留診所的時間' })
        .click();
      await expect
        .poll(() => state.decisions)
        .toMatchObject([
          {
            candidateId: 'cand_allday_001',
            action: what === '待確認' ? 'reject' : 'resolve'
          }
        ]);
    });

  for (const width of [390, 1280])
    test(`處理完的提示條：和卡片同寬、字從同一條線開始、黏住時上面留空（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await mockReview(page);
      await page.goto('/staff?calendarPilot=1');
      const target = card(page, '忙碌：會議');
      await target.getByRole('button', { name: '不新增忙碌時段' }).click();
      await page
        .getByRole('dialog')
        .getByRole('button', { name: '不新增忙碌時段' })
        .click();
      const status = page.getByRole('status');
      await page.mouse.move(1, 1);
      await expect(status).toHaveAttribute('data-tone', 'info', {
        timeout: 15_000
      });
      const inside = (node: Element) => {
        const box = node.getBoundingClientRect();
        const { paddingLeft, paddingRight } = getComputedStyle(node);
        return [box.left, box.right, paddingLeft, paddingRight];
      };
      expect(await status.evaluate(inside)).toEqual(
        await page.locator('[data-candidates] > li').first().evaluate(inside)
      );
      await page.evaluate(() => window.scrollTo(0, 700));
      await expect
        .poll(() =>
          status.evaluate((node) =>
            Math.round(node.getBoundingClientRect().top)
          )
        )
        .toBe(8);
    });

  test('只給看的時間沒有框，有框的都按得下去', async ({ page }) => {
    await mockReview(page);
    await page.goto('/staff?calendarPilot=1');
    await expect(page.locator('div.cp-side').first()).toBeVisible();
    for (const width of [375, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      for (const [theme, forcedColors] of [
        ['light', 'none'],
        ['warm', 'none'],
        ['dark', 'none'],
        ['light', 'active']
      ] as const) {
        await page.emulateMedia({ forcedColors });
        await setTheme(page, theme);
        // 框＝看得見的邊線，或自己的底（漸層字那一層不算）。
        const framed = { shown: [] as boolean[], pressed: [] as boolean[] };
        for (const side of await page.locator('.cp-side').all()) {
          const { line, pressable } = await side.evaluate((node) => {
            const style = getComputedStyle(node);
            return {
              line:
                parseFloat(style.borderTopWidth) > 0 &&
                style.borderTopStyle !== 'none',
              pressable: node.matches('button')
            };
          });
          framed[pressable ? 'pressed' : 'shown'].push(
            line || (await side.evaluate(ownFace)) !== 'none'
          );
        }
        expect(framed.shown.length).toBeGreaterThan(0);
        expect(framed.pressed.length).toBeGreaterThan(0);
        expect(framed.shown, `${width} ${theme}`).not.toContain(true);
        expect(framed.pressed, `${width} ${theme}`).not.toContain(false);
      }
    }
  });

  // 「找不到是哪位客／人」「改時／間」「幫客／人約」：放大文字時短詞被拆成兩行。
  for (const width of [320, 375, 390])
    test(`${width}px、文字 200%：每張卡的標題、日期、說明與按鈕，短詞整組不拆行`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await mockReview(page);
      await page.goto('/staff?calendarPilot=1');
      const cards = page.locator('[data-candidates] > .cp-event');
      await expect(cards).toHaveCount(9);
      await doubleText(page);
      expect(await loosePieces(page.locator('#cp-main'))).toEqual([]);
      expect(
        await splitWords(
          cards.locator(
            ':is(.cp-headline, .cp-subtle, .cp-diff dd, .cp-button)'
          ),
          [
            ...['找不到', '是哪位客人', '兩邊都改過', '被改了', '被刪除了'],
            ...['客人約不到', '這段時間', '寫的是誰', '客人約', '工作臺'],
            ...['改時間', '改期', '取消', '已到診', '已完成', '不能'],
            ...['忙碌時段', '診所的時間', '標記已處理', 'Google 日曆'],
            ...['9月8日（日）', '9月10日（二）', '14:00', '–11:30']
          ]
        )
      ).toEqual([]);
      // 標點不因為前面的詞整組換行而跑到行首。
      for (const line of await textLines(cards.locator('.cp-subtle')))
        expect(line).not.toMatch(/^[，。、；：」）]/);
    });

  for (const zoom of [1, 2])
    test(`320px${zoom === 2 ? '、文字 200%' : ''}：確認框的日期與時間不從中間拆開，標點不在行首`, async ({
      page
    }) => {
      await page.setViewportSize({ width: 320, height: 844 });
      await mockReview(page);
      await page.goto('/staff?calendarPilot=1');
      const target = card(page, '測試患者 17 初診 止鼾');
      await expect(target).toBeVisible();
      if (zoom === 2) await doubleText(page);
      for (const name of ['保留診所的時間', '採用 Google 的時間']) {
        await target.getByRole('button', { name }).click();
        const words = page
          .getByRole('dialog', { name: `${name}？` })
          .locator('#cp-confirm-detail :is(p, .cp-plan > :last-child)');
        const lines = await textLines(words);
        // 放得下就一整組一行；放大到一行只剩六七個字時，日期、星期、時間各自完整。
        const whole = zoom === 1 ? /9月8日（日）14:00/ : /14:00/;
        expect(lines.some((line) => whole.test(line))).toBe(true);
        for (const line of lines) {
          expect(line).not.toMatch(/^[，。、；：」）]/);
          expect(line, line).not.toMatch(/\d月$|^\d*日|:$|^:|^（$|→.*\d月$/);
        }
        await page.keyboard.press('Escape');
      }
    });

  test('320px、文字 200%：確認框打開時從標題開始看，「？」不單獨一行', async ({
    page
  }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await mockReview(page);
    await page.goto('/staff?calendarPilot=1');
    const target = card(page, '測試患者 17 初診 止鼾');
    await expect(target).toBeVisible();
    await doubleText(page);
    for (const name of ['保留診所的時間', '採用 Google 的時間']) {
      await target.getByRole('button', { name }).click();
      const dialog = page.getByRole('dialog', { name: `${name}？` });
      const back = dialog.getByRole('button', { name: '先不要' });
      await expect(back).toBeFocused();
      // 比一個畫面長才有得捲；焦點在最下面的按鈕，畫面仍停在標題。
      expect(
        await dialog.evaluate((node) => node.scrollHeight - node.clientHeight)
      ).toBeGreaterThan(0);
      const heading = dialog.getByRole('heading', { level: 2 });
      await expect(heading).toBeInViewport({ ratio: 1 });
      const lines = await textLines(heading);
      expect(lines.at(-1)!.length, lines.join('／')).toBeGreaterThan(2);
      // 往下按 Tab 時照樣捲得到按鈕。
      await page.keyboard.press('Tab');
      await expect(dialog.getByRole('button', { name })).toBeInViewport({
        ratio: 1
      });
      await page.keyboard.press('Escape');
    }
  });

  test('a booking whose end was dragged into the next day names the new start in the confirmation', async ({
    page
  }) => {
    await mockReview(page, {
      candidatesGet: async (_count, route) => {
        await route.fulfill({
          json: [
            {
              ...REVIEW_BASE,
              candidateId: 'cand_upd_031',
              kind: 'update_appointment',
              status: 'pending',
              displayLabel: 'A17 初診 止鼾',
              appointmentId: 'apt_opaque_002',
              changedFields: ['startsAt', 'endsAt'],
              // 台北 9/8 14:00 到隔天 14:30。
              startsAt: '2030-09-08T06:00:00.000Z',
              endsAt: '2030-09-09T06:30:00.000Z',
              before: {
                kind: 'appointment',
                displayLabel: 'A17 初診 止鼾',
                ...slot(8, 2)
              }
            }
          ]
        });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    const moved = card(page, '測試患者 17 初診 止鼾');
    const past = '9月8日（日）10:00–10:30';
    const next = '9月8日（日）14:00–9月9日（一）14:30';
    for (const [name, change] of [
      ['採用 Google 的時間', `診所${past}→改成${next}Google日曆不變`],
      ['保留診所的時間', `診所不變Google日曆${next}→改成${past}`]
    ] as const) {
      await moved.getByRole('button', { name }).click();
      const words = page
        .getByRole('dialog', { name: `${name}？` })
        .locator('#cp-confirm-detail');
      expect((await words.textContent())!.replace(/\s/g, '')).toContain(change);
      await page.keyboard.press('Escape');
    }
  });

  test('補上資料 names the event by its day and time in large figures, never by its Google title', async ({
    page
  }) => {
    const state = await mockReview(page);
    const unread = {
      ...REVIEW_BASE,
      kind: 'invalid_format',
      status: 'pending',
      displayLabel: '格式需修正',
      validationErrors: ['title_format_invalid']
    };
    state.candidates = [
      { ...unread, candidateId: 'cand_inv_021', ...slot(12, 6), before: null },
      // Google 上的時間讀不出來時，寫診所原本那一筆的時間。
      {
        ...unread,
        candidateId: 'cand_inv_022',
        startsAt: null,
        endsAt: null,
        before: {
          kind: 'appointment',
          displayLabel: 'A19 初診 止鼾',
          ...slot(13, 5)
        }
      }
    ];
    await page.goto('/staff?calendarPilot=1');
    for (const [id, day, time] of [
      ['cand_inv_021', '9月12日（四）', '14:00'],
      ['cand_inv_022', '9月13日（五）', '13:00']
    ] as const) {
      const dialog = await openCorrection(
        page,
        page.locator(`[data-candidate-id="${id}"]`)
      );
      const which = dialog.locator('.cp-value');
      await expect(which).toContainText(day);
      await expect(which).toContainText(time);
      expect(
        await which
          .locator('.cp-when')
          .last()
          .evaluate((node) => parseFloat(getComputedStyle(node).fontSize))
      ).toBeGreaterThanOrEqual(20);
      await expect(dialog).not.toContainText('A19');
      await dialog.getByRole('button', { name: '關閉' }).click();
    }
  });

  test('only a mouse gets a hover colour: a tapped button does not stay grey', async ({
    page
  }) => {
    await mockReview(page);
    await page.goto('/staff?calendarPilot=1');
    await expect(card(page, '忙碌：會議')).toBeVisible();
    const loose = await page.evaluate(() => {
      const found: string[] = [];
      const walk = (rules: CSSRuleList, guarded: boolean) => {
        for (const rule of rules) {
          if (rule instanceof CSSMediaRule)
            walk(
              rule.cssRules,
              guarded || /hover:\s*hover/.test(rule.conditionText)
            );
          else if (
            rule instanceof CSSStyleRule &&
            !guarded &&
            /\.cp-[^,]*:hover/.test(rule.selectorText)
          )
            found.push(rule.selectorText);
        }
      };
      for (const sheet of document.styleSheets) walk(sheet.cssRules, false);
      return found;
    });
    expect(loose).toEqual([]);
  });

  for (const width of [320, 360, 375])
    test(`the two times sit side by side from 360 up, whole, at ${width}px`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await mockReview(page);
      await page.goto('/staff?calendarPilot=1');
      const beside = async () => {
        const [clinic, google] = await Promise.all(
          ['保留診所的時間', '採用 Google 的時間'].map((name) =>
            card(page, '測試患者 17 初診 止鼾')
              .getByRole('button', { name })
              .boundingBox()
          )
        );
        return google!.x >= clinic!.x + clinic!.width;
      };
      await expect(card(page, '測試患者 17 初診 止鼾')).toBeVisible();
      expect(await beside()).toBe(width >= 360);
      expect(await page.evaluate(cardOverflowProbe)).toEqual([]);
      expect(await page.evaluate(readabilityProbe)).toMatchObject({
        overflow: 0,
        brokenDatesOrTimes: [],
        // 手機的字放得下一行；測試機的英文字寬得多，360 會在 Google 後面換行。
        ...(width === 360 ? {} : { brokenButtons: [] })
      });
      if (width !== 375) return;
      await doubleText(page);
      await expect.poll(beside).toBe(false);
      expect(await page.evaluate(cardOverflowProbe)).toEqual([]);
    });

  for (const width of [390, 900, 1280])
    test(`every card shares the same column lines, two buttons in a row are equally wide, and no side is thicker at ${width}px`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 900 });
      const state = await mockReview(page);
      state.candidates.push({
        ...REVIEW_BASE,
        candidateId: 'cand_inv_011',
        kind: 'invalid_format',
        status: 'pending',
        displayLabel: '格式需修正',
        startsAt: null,
        endsAt: null,
        before: null
      });
      await page.goto('/staff?calendarPilot=1');
      const lines = async (target: ReturnType<typeof card>, second: string) => {
        const box = (await target.locator('.cp-side').first().boundingBox())!;
        const other = (await target.locator(second).last().boundingBox())!;
        return [box.x, box.x + box.width, other.x, other.x + other.width];
      };
      const pair = await lines(card(page, '測試患者 17 初診 止鼾'), '.cp-side');
      if (width > 390)
        for (const label of ['忙碌：會議', '未對應事件', '格式需修正']) {
          const own = await lines(card(page, label), '.cp-actions');
          for (const [index, at] of own.entries())
            expect(
              Math.abs(at - pair[index]!),
              `${label} ${index}`
            ).toBeLessThanOrEqual(1);
        }
      const uneven = await page
        .locator('[data-candidates] .cp-actions')
        .evaluateAll((rows) =>
          rows.flatMap((row) => {
            const boxes = [...row.children].map((node) =>
              node.getBoundingClientRect()
            );
            return boxes.flatMap((box, index) => {
              const next = boxes[index + 1];
              return next &&
                Math.abs(next.top - box.top) < 4 &&
                Math.abs(next.width - box.width) > 1
                ? [`${row.textContent} ${box.width} ${next.width}`]
                : [];
            });
          })
        );
      expect(uneven).toEqual([]);
      // 分類寫在標題裡，不靠左邊那條粗線的顏色。
      expect(
        await card(page, '忙碌：會議').evaluate((node) => {
          const style = getComputedStyle(node);
          return style.borderInlineStartWidth === style.borderInlineEndWidth;
        })
      ).toBe(true);
    });

  // 2026-12-26 看圖：三顆按鈕的卡，按鈕掉到時間框下面另一排。每一種卡的時間框和按鈕都在
  // 同一排，上緣、下緣都切齊；放大文字時一樣，只是按鈕自己上下排。
  for (const [width, zoom] of [
    [1280, 1],
    [1024, 1],
    [1280, 2],
    [1024, 2]
  ] as const)
    test(`the time and its buttons share one row, top and bottom, on every kind of card (${width}px, ${zoom * 100}%)`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 900 });
      const state = await mockReview(page);
      let added = 0;
      const more = (kind: string, extra: Record<string, unknown>) => ({
        ...REVIEW_BASE,
        candidateId: `cand_more_${(added += 1)}`,
        kind,
        status: 'pending',
        displayLabel: '未對應事件',
        ...slot(20, 2),
        before: null,
        ...extra
      });
      state.candidates.push(
        ...([
          more('invalid_format', { displayLabel: '格式需修正' }),
          more('invalid_format', {
            displayLabel: '格式需修正',
            validationErrors: ['title_missing', 'time_missing'],
            startsAt: null,
            endsAt: null
          }),
          more('create_appointment', { displayLabel: 'A23 初診 止鼾' }),
          more('release_block', {
            displayLabel: '忙碌：休假',
            startsAt: null,
            endsAt: null,
            before: { displayLabel: '忙碌：休假', ...slot(20, 5) }
          }),
          // 三顆按鈕：找不到是誰、有建議的客人、不能直接新增。
          more('unmatched', { status: 'unmatched' }),
          more('unmatched', {
            status: 'unmatched',
            suggestedPatientId: 'patient_1',
            suggestedPatientName: '合成患者乙'
          }),
          more('unmatched', {
            status: 'unmatched',
            endsAt: '2030-09-20T02:45:00.000Z'
          })
        ] as unknown as typeof state.candidates)
      );
      await page.goto('/staff?calendarPilot=1');
      await expect(page.locator('[data-candidates] > li')).toHaveCount(16);
      if (zoom === 2) await doubleText(page);
      const rows = () =>
        page.locator('[data-candidates] > li').evaluateAll((cards) =>
          cards.flatMap((card) => {
            const actions = [...card.querySelectorAll('.cp-actions > *')].map(
              (node) => node.getBoundingClientRect()
            );
            if (actions.length === 0) return [];
            const time = card
              .querySelector('.cp-side')!
              .getBoundingClientRect();
            const off = [
              time.top - Math.min(...actions.map(({ top }) => top)),
              time.bottom - Math.max(...actions.map(({ bottom }) => bottom)),
              // 按鈕在時間框右邊，不疊在一起。
              Math.min(0, actions[0]!.left - time.right)
            ].map(Math.round);
            return off.some((by) => Math.abs(by) > 1)
              ? [`${card.querySelector('strong')!.textContent}: ${off.join()}`]
              : [];
          })
        );
      await expect.poll(rows).toEqual([]);
      expect(await page.evaluate(cardOverflowProbe)).toEqual([]);
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth
        )
      ).toBeLessThanOrEqual(0);
    });

  test('a page that cannot load carries the clinic mark', async ({ page }) => {
    await mockReview(page, {
      candidatesGet: async (_count, route) => {
        await route.fulfill({ status: 503, json: {} });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    await expect(page.getByRole('button', { name: '重新讀取' })).toBeVisible();
    const mark = page.getByRole('img', { name: '一森渼 Beau Essence' });
    await expect(mark).toBeVisible();
    await expect
      .poll(async () => (await mark.boundingBox())!.height)
      .toBeGreaterThan(80);
    await expect(page.getByRole('heading', { name: '日曆審核' })).toBeVisible();
  });
});

// CALENDAR-MOBILE-NAV-2026-12-26：手機的日曆審核和工作臺用同一條底部選單。
test.describe('CAL-PILOT phone bottom navigation', () => {
  test.beforeEach(async ({ page }) => {
    await suppressDailyNotice(page);
    await page.addInitScript((role) => {
      if (sessionStorage.getItem('calPilotCsrf') === null)
        sessionStorage.setItem('calPilotCsrf', 'csrf_test_token');
      sessionStorage.setItem('calPilotRole', role);
    }, calendarBookingRole);
  });
  const nav = (page: import('@playwright/test').Page) =>
    page.getByRole('navigation', { name: '工作臺導覽' });
  const TABS = [
    ['今天', '#overview'],
    ['本週', '#week-section'],
    ['回診', '#follow-up-section'],
    ['日曆', ''],
    ['更多', '#more-section']
  ] as const;

  for (const width of [320, 375, 390])
    test(`the same menu as the workbench, on 日曆, covering nothing (${width}px)`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 700 });
      await mockReview(page);
      await page.goto('/staff?calendarPilot=1');
      await expect(page.locator('[data-candidates] > li')).toHaveCount(9);
      const links = nav(page).getByRole('link');
      await expect(links).toHaveCount(TABS.length);
      for (const [index, [name]] of TABS.entries()) {
        await expect(links.nth(index)).toContainText(name);
        await expect(links.nth(index).locator('svg')).toBeVisible();
      }
      await expect(nav(page).locator('[aria-current="page"]')).toHaveText(
        '日曆'
      );
      await expect(nav(page).locator('.is-active')).toHaveCount(1);
      const bar = (await nav(page).boundingBox())!;
      expect(Math.round(bar.y + bar.height)).toBe(700);
      expect(bar.x).toBe(0);
      expect(bar.width).toBe(width);
      // 頁首不再重複：返回工作臺在選單裡，登出在「更多」裡。
      await expect(page.getByRole('link', { name: '返回工作臺' })).toBeHidden();
      await expect(page.getByRole('button', { name: '登出' })).toBeHidden();
      // 工作臺其餘的部分仍藏著。
      await expect(page.locator('.app-shell .brand')).toBeHidden();
      await expect(page.locator('#main-content')).toBeHidden();
      // 捲到底：最後一張卡的按鈕與頁面最下面都在選單上方。
      await page.evaluate(() =>
        window.scrollTo(0, document.documentElement.scrollHeight)
      );
      await settledScroll(page);
      const last = (await page
        .locator('[data-candidates] > li')
        .last()
        .getByRole('button')
        .last()
        .boundingBox())!;
      expect(last.y + last.height).toBeLessThanOrEqual(bar.y);
      const end = (await page.locator('#cp-main').boundingBox())!;
      expect(end.y + end.height).toBeLessThanOrEqual(bar.y);
      // 鍵盤走到的按鈕也不會停在選單後面。
      await page.evaluate(() => window.scrollTo(0, 0));
      for (const button of await page
        .locator('[data-candidates] button:enabled')
        .all()) {
        await button.focus();
        await settledScroll(page);
        const box = (await button.boundingBox())!;
        expect(box.y + box.height).toBeLessThanOrEqual(bar.y);
      }
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth
        )
      ).toBeLessThanOrEqual(0);
      // 確認框蓋在選單上面，按得到裡面的每一顆。
      await page
        .locator('[data-candidates]')
        .getByRole('button', { name: '不新增忙碌時段' })
        .first()
        .click();
      const dialog = page.locator('dialog.cp-dialog[open]');
      for (const button of await dialog.getByRole('button').all())
        await button.click({ trial: true });
    });

  // 2026-12-26 看圖：手機頁首、更新時間與重新整理和工作臺同一套。工作臺的頁首在同一份
  // 網頁裡（藏著），直接拿它現在的樣子來比，不抄數字。
  for (const width of [320, 375, 390, 600, 768])
    test(`the header is the workbench’s own band, with its update time and refresh icon (${width}px)`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 700 });
      await mockReview(page);
      await page.goto('/staff?calendarPilot=1');
      await expect(page.locator('[data-candidates] > li')).toHaveCount(9);
      const looks = await page.evaluate(() => {
        const look = (header: string, name: string, page: string) => {
          const style = (selector: string) =>
            getComputedStyle(document.querySelector(selector)!);
          const band = style(header);
          return {
            band: [
              band.backgroundImage,
              band.borderTopWidth,
              band.borderRadius,
              band.boxShadow,
              band.paddingTop,
              band.paddingLeft
            ],
            mark: style(`${header} .brand-mark`).height,
            gap: style(`${header} .brand`).columnGap,
            text: [name, page].map((part) => {
              const { color, fontSize, fontWeight } = style(
                `${header} ${part}`
              );
              return [color, fontSize, fontWeight];
            })
          };
        };
        return [
          look('.cp-topbar', '.brand strong', '.cp-page > span'),
          look('.app-shell .topbar', '.brand strong', '.brand small')
        ];
      });
      expect(looks[0]).toEqual(looks[1]);
      expect(looks[0]!.band[0]).toContain('gradient');
      // 高度也一樣：「測試資料」跟在頁名後面，不另外占一排。
      if (width >= 375)
        expect(
          (await page.locator('.cp-topbar').boundingBox())!.height
        ).toBeLessThanOrEqual(72);
      // 滿版，貼齊畫面最上面。
      const band = (await page.locator('.cp-topbar').boundingBox())!;
      expect([band.x, band.y, band.width].map(Math.round)).toEqual([
        0,
        0,
        width
      ]);
      await expect(page.locator('.cp-topbar')).toContainText('日曆審核');
      await expect(
        page.locator('.cp-topbar').getByText('測試資料')
      ).toBeVisible();
      // 更新時間只寫「更新於 14:00」，按鈕只看得到圖示，名稱照樣讀得到。
      const line = page.locator('.cp-head .sync-line');
      const refresh = line.getByRole('button', {
        name: '重新整理資料',
        exact: true
      });
      const box = (await refresh.boundingBox())!;
      expect([box.width, box.height].map(Math.round)).toEqual([44, 44]);
      expect(await refresh.locator('svg').innerHTML()).toBe(
        await page.locator('#sync-refresh svg').innerHTML()
      );
      await expect(line).toHaveText(/^更新於 \d\d:\d\d/u);
      // 更新時間寫成一行，不折。放得下就和標題同一排；手機放不下，整行在標題下面。
      expect((await line.boundingBox())!.height).toBeLessThanOrEqual(45);
      expect(await textLines(line.locator('> span'))).toHaveLength(1);
      const title = (await page.locator('.cp-head h1').boundingBox())!;
      if (width >= 600)
        expect(
          Math.abs(title.y + title.height / 2 - (box.y + box.height / 2))
        ).toBeLessThanOrEqual(2);
      else {
        expect(box.y).toBeGreaterThanOrEqual(title.y + title.height);
        expect((await line.boundingBox())!.x).toBeCloseTo(title.x, 0);
      }
    });

  test('on a computer the header card stays, and the update time is written the same way', async ({
    page
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockReview(page);
    await page.goto('/staff?calendarPilot=1');
    await expect(page.locator('[data-candidates] > li')).toHaveCount(9);
    const topbar = page.locator('.cp-topbar');
    await expect(
      topbar.getByRole('link', { name: '返回工作臺' })
    ).toBeVisible();
    await expect(topbar.getByRole('button', { name: '登出' })).toBeVisible();
    expect(
      await topbar.evaluate((node) => {
        const style = getComputedStyle(node);
        return [style.backgroundImage, style.borderTopWidth];
      })
    ).toEqual(['none', '1px']);
    const line = page.locator('.cp-head .sync-line');
    await expect(line).toHaveText(/^更新於 \d\d:\d\d/u);
    const button = (await line
      .getByRole('button', { name: '重新整理資料', exact: true })
      .boundingBox())!;
    expect(Math.round(button.width)).toBe(44);
    const title = (await page.locator('.cp-head h1').boundingBox())!;
    expect(
      Math.abs(title.y + title.height / 2 - (button.y + button.height / 2))
    ).toBeLessThanOrEqual(2);
  });

  test('every item goes to its workbench page without asking, like 返回工作臺', async ({
    page
  }) => {
    await page.setViewportSize({ width: 375, height: 700 });
    await mockReview(page);
    for (const [name, hash] of TABS) {
      if (hash === '') continue;
      await page.goto('/staff?calendarPilot=1');
      await expect(page.locator('[data-candidates] > li')).toHaveCount(9);
      await nav(page).getByRole('link', { name }).click();
      await page.waitForURL(`**/staff${hash}`);
      await expect(page.locator('.cp-shell')).toHaveCount(0);
      await expect(page.locator(hash)).toBeVisible();
      await expect(nav(page).locator('[aria-current="page"]')).toContainText(
        name
      );
    }
  });

  test('登出 is in 更多 and signs out', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 700 });
    const state = await mockReview(page);
    await page.goto('/staff?calendarPilot=1');
    await expect(page.locator('[data-candidates] > li')).toHaveCount(9);
    await nav(page).getByRole('link', { name: '更多' }).click();
    await page
      .locator('#more-section')
      .getByRole('button', { name: '登出' })
      .click();
    await expect.poll(() => state.deletes).toBe(1);
  });

  test('taking over an event hands the menu back to the workbench', async ({
    page
  }) => {
    await page.setViewportSize({ width: 375, height: 700 });
    await mockTakeover(page);
    await page.goto(TAKE_REVIEW);
    await expect(nav(page).locator('[aria-current="page"]')).toHaveText('日曆');
    await page.getByRole('button', { name: '新增這筆預約' }).click();
    await expect(page.locator('#booking-section')).toBeVisible();
    await expect(nav(page).getByRole('link', { name: '今天' })).toHaveAttribute(
      'href',
      '#overview'
    );
    await expect(
      nav(page).getByRole('link', { name: '日曆' })
    ).not.toHaveAttribute('aria-current', 'page');
  });

  // 建好預約按「回日曆審核頁」：審核頁又蓋在工作臺上，選單要跟著標回「日曆」，每一項
  // 都真的離開審核頁，不是只改網址的井號。
  const bookTakenOver = async (page: import('@playwright/test').Page) => {
    await page.getByRole('button', { name: '新增這筆預約' }).click();
    await expect(page.locator('#booking-name')).toHaveValue(TAKE_NAME);
    await page.locator('#booking-nationality [value="domestic"]').check();
    await page.locator('#booking-notice-channel [value="front_desk"]').check();
    await page.locator('#booking-form button[type="submit"]').click();
    await expect(page.locator('#booking-done')).toBeVisible();
  };
  const onReview = async (page: import('@playwright/test').Page) => {
    await expect(page.locator('.cp-shell')).toBeVisible();
    await expect(nav(page).locator('[aria-current="page"]')).toHaveText('日曆');
    await expect(nav(page).locator('.is-active')).toHaveCount(1);
  };

  for (const [name, hash] of TABS.filter(([, hash]) => hash !== ''))
    test(`back from the workbench, 日曆 is marked and ${name} leaves the review page`, async ({
      page
    }) => {
      await page.setViewportSize({ width: 375, height: 700 });
      await mockTakeover(page);
      await page.goto(TAKE_REVIEW);
      await bookTakenOver(page);
      await page.getByRole('button', { name: '回日曆審核頁' }).click();
      await onReview(page);
      await nav(page).getByRole('link', { name }).click();
      await expect(page.locator('.cp-shell')).toHaveCount(0);
      await expect(page.locator(hash)).toBeVisible();
      await expect(nav(page).locator('[aria-current="page"]')).toContainText(
        name
      );
      if (hash !== '#more-section') return;
      const logout = page.locator(hash).getByRole('button', { name: '登出' });
      await expect(logout).toBeVisible();
      await logout.click({ trial: true });
    });

  test('back from the workbench when the list cannot be read again, the menu still works', async ({
    page
  }) => {
    await page.setViewportSize({ width: 375, height: 700 });
    await mockTakeover(page);
    await page.goto(TAKE_REVIEW);
    await bookTakenOver(page);
    await page.route('**/v1/calendar/candidates', (route) =>
      route.fulfill({ status: 503, json: {} })
    );
    await page.getByRole('button', { name: '回日曆審核頁' }).click();
    await expect(page.locator('.cp-shell')).toContainText(
      '預約已建立，但清單暫時無法重新讀取。'
    );
    await onReview(page);
    await nav(page).getByRole('link', { name: '今天' }).click();
    await expect(page.locator('.cp-shell')).toHaveCount(0);
    await expect(page.locator('#overview')).toBeVisible();
  });

  test('為建議的客人建立預約：建好就回到審核頁，選單標在日曆', async ({
    page
  }) => {
    await page.setViewportSize({ width: 375, height: 700 });
    // 系統不接手的那一格：建立後不用按，自己回到審核頁。
    await mockTakeover(page, {
      candidates: [
        takeCandidate({
          kind: 'invalid_format',
          status: 'pending',
          titlePrefill: undefined,
          suggestedPatientId: 'patient_opaque_001',
          suggestedPatientName: TAKE_NAME
        })
      ]
    });
    await page.goto(TAKE_REVIEW);
    await page.getByRole('button', { name: `為${TAKE_NAME}建立預約` }).click();
    await expect(page.locator('#booking-slot-hint')).toContainText('14:00');
    await expect(nav(page).getByRole('link', { name: '今天' })).toHaveAttribute(
      'href',
      '#overview'
    );
    await page.locator('#booking-items [data-booking-item]').first().check();
    await page.locator('#booking-notice-channel [value="front_desk"]').check();
    await page.locator('#booking-form button[type="submit"]').click();
    await onReview(page);
    await nav(page).getByRole('link', { name: '更多' }).click();
    await expect(page.locator('.cp-shell')).toHaveCount(0);
    await page
      .locator('#more-section')
      .getByRole('button', { name: '登出' })
      .click({ trial: true });
  });

  // 字放大兩倍時，這一句比說明句多好幾行：頁面跟著捲一樣多，手指下的卡不動。有的瀏覽器
  // 上方變高時會自己捲回來，有的不會（iPhone）：兩種都要剛好補一次，所以開著、關著各跑一次。
  // late：WebKit 偶爾文字已經寫上去，「有訊息」的樣式隔一兩個畫面才套上，那時候才變高。
  // down：人已經往下捲，說明句捲出畫面、只看得到清單，這時瀏覽器才會自己捲。
  for (const [width, height, late, down, anchoring] of [
    [320, 1300, false, 0, false],
    [560, 900, false, 0, false],
    [560, 900, true, 0, false],
    [560, 900, false, 0, true],
    [560, 900, true, 0, true],
    [560, 900, false, 600, true],
    [560, 900, true, 600, true],
    [560, 900, true, 600, false]
  ] as const)
    test(`a long result after booking keeps the card where it was, at ${width}px with doubled text${late ? ', when its style lands late' : ''}${down ? ', scrolled down' : ''}${anchoring ? ', with scroll anchoring' : ''}`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height });
      await mockTakeover(page, {
        candidates: [
          takeCandidate({
            kind: 'invalid_format',
            status: 'pending',
            titlePrefill: undefined,
            suggestedPatientId: 'patient_opaque_001',
            suggestedPatientName: TAKE_NAME
          })
        ]
      });
      await page.goto(TAKE_REVIEW);
      await doubleText(page);
      await page.evaluate((anchoring) => {
        const sheet = new CSSStyleSheet();
        // 頁面夠長，才往下捲得動。
        sheet.replaceSync(
          `${anchoring ? '' : '* { overflow-anchor: none !important; }'}
          .cp-shell { padding-bottom: 100vh !important; }`
        );
        document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
      }, anchoring);
      await page
        .getByRole('button', { name: `為${TAKE_NAME}建立預約` })
        .click();
      await expect(page.locator('#booking-slot-hint')).toContainText('14:00');
      await page.locator('#booking-items [data-booking-item]').first().check();
      await page
        .locator('#booking-notice-channel [value="front_desk"]')
        .check();
      await page.route('**/v1/calendar/candidates', (route) =>
        route.fulfill({ status: 503, json: {} })
      );
      // 訊息寫上去的前後，卡片在畫面上的位置。
      await page.evaluate(
        ([late, down]) => {
          const at: number[] = [];
          (window as unknown as { at: number[] }).at = at;
          const plain = new CSSStyleSheet();
          if (late) {
            plain.replaceSync(
              '.cp-status-line { height: 2lh; overflow: hidden; }'
            );
            document.adoptedStyleSheets = [
              ...document.adoptedStyleSheets,
              plain
            ];
          }
          new MutationObserver(() => {
            const list = document.querySelector('[data-candidates]');
            const line = document.querySelector('[data-status-line]');
            if (!list || !line?.hasAttribute('data-tone')) return;
            if (down && at.length === 0)
              window.scrollBy({ top: down, behavior: 'instant' });
            at.push(list.getBoundingClientRect().top);
            if (line.textContent)
              requestAnimationFrame(() =>
                requestAnimationFrame(() => plain.replaceSync(''))
              );
          }).observe(document, {
            childList: true,
            subtree: true,
            attributes: true
          });
        },
        [late, down] as const
      );
      await page.locator('#booking-form button[type="submit"]').click();
      const line = page.locator('[data-status-line]');
      await expect(line).toContainText('預約已建立，但清單暫時無法重新讀取。');
      await settledScroll(page);
      const [before, after, taller] = await page.evaluate(() => [
        (window as unknown as { at: number[] }).at[0]!,
        document.querySelector('[data-candidates]')!.getBoundingClientRect()
          .top,
        document.querySelector<HTMLElement>('[data-status-line]')!
          .offsetHeight -
          document.querySelector<HTMLElement>('.cp-lead')!.offsetHeight
      ]);
      // 真的比說明句高很多，不然這一條沒有測到東西。
      expect(taller).toBeGreaterThan(24);
      expect(Math.abs(after - before)).toBeLessThanOrEqual(1);
      await expect(line).toBeInViewport();
    });

  // 清單剛畫好、說明還在寫就離開：回來時不能拿離開時量的位置去捲。
  test('going to the workbench right after the list appears and coming back does not scroll the page', async ({
    page
  }) => {
    await page.setViewportSize({ width: 560, height: 900 });
    const card = takeCandidate({
      kind: 'invalid_format',
      status: 'pending',
      titlePrefill: undefined,
      suggestedPatientId: 'patient_opaque_001',
      suggestedPatientName: TAKE_NAME
    });
    // 夠長才捲得動。
    const more = [2, 3, 4, 5].map((n) => ({
      ...card,
      candidateId: `cand_more_${n}`
    }));
    const state = await mockTakeover(page, { candidates: [card, ...more] });
    // 回來那一次讀得慢：畫面先放回來，隔一會兒才有新的說明。
    await page.route('**/v1/calendar/candidates', async (route) => {
      if (state.candidateReads >= 2)
        await new Promise((resolve) => setTimeout(resolve, 300));
      await route.fallback();
    });
    await page.addInitScript(
      ([label, id]) => {
        // 慢的手機：離開之前排好的下一個畫面，離開之後才輪到。
        const frame = window.requestAnimationFrame.bind(window);
        const late: FrameRequestCallback[] = [];
        window.requestAnimationFrame = (run) => late.push(run);
        const moved: number[] = [];
        Object.assign(window, { moved });
        window.addEventListener('scroll', () => moved.push(window.scrollY));
        const go = new MutationObserver(() => {
          const button = [
            ...document.querySelectorAll<HTMLElement>(
              '[data-candidates] button'
            )
          ].find((node) => node.textContent === label);
          if (!button) return;
          go.disconnect();
          button.click();
          const away = setInterval(() => {
            if (document.querySelector('.cp-shell')) return;
            clearInterval(away);
            for (const run of late) run(performance.now());
            window.requestAnimationFrame = frame;
            window.dispatchEvent(
              new CustomEvent('beauessence:calendar-booking-created', {
                detail: { candidateId: id }
              })
            );
          }, 5);
        });
        go.observe(document, { childList: true, subtree: true });
      },
      [`為${TAKE_NAME}建立預約`, card['candidateId']]
    );
    await page.goto(TAKE_REVIEW);
    await expect(page.locator('[data-status-line]')).toContainText(
      '預約已建立'
    );
    await settledScroll(page);
    expect(
      await page.evaluate(
        () => (window as unknown as { moved: number[] }).moved
      )
    ).toEqual([]);
  });

  test('leaving the booking half way: the menu works in the workbench and 日曆 goes back', async ({
    page
  }) => {
    await page.setViewportSize({ width: 375, height: 700 });
    await mockTakeover(page);
    await page.goto(TAKE_REVIEW);
    await page.getByRole('button', { name: '新增這筆預約' }).click();
    await expect(page.locator('#booking-name')).toHaveValue(TAKE_NAME);
    await nav(page).getByRole('link', { name: '本週' }).click();
    await expect(page.locator('#week-section')).toBeVisible();
    await expect(nav(page).locator('[aria-current="page"]')).toContainText(
      '本週'
    );
    await nav(page).getByRole('link', { name: '日曆' }).click();
    await onReview(page);
    await nav(page).getByRole('link', { name: '今天' }).click();
    await expect(page.locator('.cp-shell')).toHaveCount(0);
    await expect(page.locator('#overview')).toBeVisible();
  });

  test('the browser’s back button on the review page leaves the menu on 日曆', async ({
    page
  }) => {
    await page.setViewportSize({ width: 375, height: 700 });
    await mockTakeover(page);
    await page.goto(TAKE_REVIEW);
    await bookTakenOver(page);
    await page.getByRole('button', { name: '回日曆審核頁' }).click();
    await onReview(page);
    await page.goBack();
    await onReview(page);
    await nav(page).getByRole('link', { name: '今天' }).click();
    await expect(page.locator('.cp-shell')).toHaveCount(0);
    await expect(page.locator('#overview')).toBeVisible();
  });

  test('something unsaved in the workbench: the menu asks first, on top of the review page', async ({
    page
  }) => {
    await page.setViewportSize({ width: 375, height: 700 });
    let answer = () => {};
    const waiting = new Promise<void>((resolve) => {
      answer = resolve;
    });
    await mockTakeover(page, {
      candidates: [
        takeCandidate({
          kind: 'invalid_format',
          status: 'pending',
          titlePrefill: undefined,
          suggestedPatientId: 'patient_opaque_001',
          suggestedPatientName: TAKE_NAME
        })
      ],
      appointments: [
        visit('appointment_a', {
          status: 'confirmed',
          startsAt: TAKE_START,
          endsAt: TAKE_END,
          patient: { name: '陳志豪', phone: '0912000222' }
        })
      ]
    });
    await page.route('**/v1/bookings', async (route) => {
      if (route.request().method() === 'POST') await waiting;
      await route.fallback();
    });
    await page.goto(TAKE_REVIEW);
    await page.getByRole('button', { name: `為${TAKE_NAME}建立預約` }).click();
    await expect(page.locator('#booking-slot-hint')).toContainText('14:00');
    await page.locator('#booking-items [data-booking-item]').first().check();
    await page.locator('#booking-notice-channel [value="front_desk"]').check();
    await page.locator('#booking-form button[type="submit"]').click();
    // 還在送出時先去看別的客人，備註寫到一半；預約建好就自己回到審核頁。
    await page.evaluate(() => {
      location.hash = '#appointments-section';
    });
    await page.locator('#appointment-status-filter').selectOption('all');
    const other = page.locator(
      '#appointments [data-appointment-card="appointment_a"]'
    );
    await openCard(other);
    await other.locator('.appt-note-input').fill('請提早到');
    answer();
    await onReview(page);
    const ask = page.getByRole('dialog', { name: '離開這一頁？' });
    for (const name of ['今天', '日曆']) {
      await nav(page).getByRole('link', { name }).click();
      await expect(ask).toBeVisible();
      await expect(ask).toContainText('預約卡片有還沒存的內容');
      await ask.getByRole('button', { name: '返回' }).click();
      await expect(ask).toBeHidden();
      await onReview(page);
    }
    await nav(page).getByRole('link', { name: '今天' }).click();
    await ask.getByRole('button', { name: '離開' }).click();
    await expect(page.locator('.cp-shell')).toHaveCount(0);
    await expect(page.locator('#overview')).toBeVisible();
  });

  test.describe('only the text enlarged', () => {
    test.use({ isMobile: true });
    for (const text of [160, 200])
      test(`the last card stays clear of the bottom menu (${text}%)`, async ({
        page
      }) => {
        await mockReview(page);
        await page.setViewportSize({ width: 390, height: 700 });
        await page.goto('/staff?calendarPilot=1');
        await expect(page.locator('[data-candidates] > li')).toHaveCount(9);
        await onlyText(page.locator('[data-candidates] button').first(), text);
        for (const width of [320, 340, 390]) {
          await page.setViewportSize({ width, height: 700 });
          expect(
            await hiddenByMenu(page, '.cp-shell'),
            `${width}px`
          ).toBeLessThanOrEqual(0);
        }
      });
  });

  test('no bottom menu on a computer; the header keeps both buttons', async ({
    page
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockReview(page);
    await page.goto('/staff?calendarPilot=1');
    await expect(page.locator('[data-candidates] > li')).toHaveCount(9);
    await expect(page.locator('#workspace-navigation')).toBeHidden();
    await expect(page.getByRole('link', { name: '返回工作臺' })).toBeVisible();
    await expect(page.getByRole('button', { name: '登出' })).toBeVisible();
  });
});

// 和工作臺同一條規則（modules/press.js）：手按著的時候畫面不動，放開才換。每一條都是按著一顆
// 按鈕時，伺服器的答案或檔案剛好到。
test.describe('CAL-PILOT nothing moves under a held button', () => {
  /** 還沒答完的請求有幾個。 */
  const reading = new WeakMap<import('@playwright/test').Page, number>();
  test.beforeEach(async ({ page }) => {
    const add = (count: number) => () =>
      reading.set(page, (reading.get(page) ?? 0) + count);
    page.on('request', add(1));
    page.on('requestfinished', add(-1));
    page.on('requestfailed', add(-1));
    await suppressDailyNotice(page);
    await page.addInitScript(() => {
      sessionStorage.setItem('calPilotCsrf', 'csrf_test_token');
      sessionStorage.setItem('calPilotRole', 'manager');
    });
  });

  type Route = import('@playwright/test').Route;
  /** 扣住一個答案，等 let go 才放行。 */
  function hold() {
    let arrived = () => {};
    let letGo = () => {};
    const waiting = new Promise<void>((resolve) => (arrived = resolve));
    const gate = new Promise<void>((resolve) => (letGo = resolve));
    return {
      waiting,
      letGo,
      pass: async () => {
        arrived();
        await gate;
      }
    };
  }
  const early = {
    ...REVIEW_BASE,
    candidateId: 'cand_blk_000',
    kind: 'create_block',
    status: 'pending',
    displayLabel: '忙碌：公休',
    ...slot(2, 1),
    before: null
  };
  const NOTICES = {
    items: ['apt_notice_01', 'apt_notice_02'].map((appointmentId, index) => ({
      appointmentId,
      kind: 'google_event_changed',
      patientName: `合成客人${index + 1}`,
      startsAt: `2030-09-0${index + 3}T02:00:00.000Z`,
      createdAt: '2030-09-01T00:00:00.000Z'
    })),
    truncated: false
  };
  type Setup = NonNullable<Parameters<typeof mockReview>[1]>;
  type Held = ReturnType<typeof hold>;
  const fail = (route: Route) => route.fulfill({ status: 503, json: {} });
  const lower = (page: import('@playwright/test').Page) =>
    card(page, '忙碌：教育訓練').getByRole('button', {
      name: '不新增忙碌時段',
      exact: true
    });
  const reload = (page: import('@playwright/test').Page) =>
    page.getByRole('button', { name: '重新整理資料' }).click();
  const decideFirst = async (page: import('@playwright/test').Page) => {
    await card(page, '忙碌：會議')
      .getByRole('button', { name: '新增忙碌時段', exact: true })
      .click();
    await confirmBusy(page);
  };
  const CASES: Array<{
    what: string;
    set?: (held: Held) => Setup;
    /** 開始等的那一下。 */
    start: (page: import('@playwright/test').Page) => Promise<void>;
    /** 按著的那一顆；不寫就是下面那張卡的「不新增忙碌時段」。 */
    press?: (
      page: import('@playwright/test').Page
    ) => import('@playwright/test').Locator;
    /** 放開之後，答案要照樣畫上去。 */
    then: (page: import('@playwright/test').Page) => Promise<void>;
  }> = [
    {
      what: 'the reread list arrives with an earlier card',
      set: (held) => ({
        candidatesGet: async (count, route) => {
          if (count === 1) return false;
          await held.pass();
          await route.fulfill({ json: [early, ...reviewCandidates()] });
          return true;
        }
      }),
      start: reload,
      then: (page) => expect(card(page, '忙碌：公休')).toBeVisible()
    },
    {
      what: 'the reread fails',
      set: (held) => ({
        candidatesGet: async (count, route) => {
          if (count === 1) return false;
          await held.pass();
          await fail(route);
          return true;
        }
      }),
      start: reload,
      then: (page) =>
        expect(page.locator('.cp-head [data-inline-error]')).toBeVisible()
    },
    {
      what: 'a decision is answered',
      set: (held) => ({
        decide: async () => {
          await held.pass();
          return false;
        }
      }),
      start: decideFirst,
      then: (page) =>
        expect(page.locator('[data-candidates] > .cp-alert')).toBeVisible()
    },
    {
      what: 'the list after a decision arrives',
      set: (held) => ({
        candidatesGet: async (count) => {
          if (count > 1) await held.pass();
          return false;
        }
      }),
      start: decideFirst,
      then: (page) =>
        expect(page.locator('[data-candidates] > .cp-alert')).toBeVisible()
    },
    {
      what: 'a decision fails',
      set: (held) => ({
        decide: async (_decision, route) => {
          await held.pass();
          await fail(route);
          return true;
        }
      }),
      start: decideFirst,
      then: (page) =>
        expect(
          card(page, '忙碌：會議').locator('[data-inline-error]')
        ).toBeVisible()
    },
    {
      what: 'the unsent list is read again',
      set: (held) => ({
        deliveryFailures: async (count, route) => {
          if (count === 1) await fail(route);
          else {
            await held.pass();
            await route.fulfill({ json: { items: [], truncated: false } });
          }
          return true;
        }
      }),
      start: (page) =>
        page
          .locator('[data-undelivered]')
          .getByRole('button', { name: '再試一次' })
          .click(),
      then: (page) => expect(page.locator('[data-undelivered]')).toBeHidden()
    },
    {
      what: 'a notice is put away',
      set: () => ({
        takeoverNotices: async (_count, route) => {
          await route.fulfill({ json: NOTICES });
          return true;
        }
      }),
      start: (page) =>
        page
          .locator('[data-takeover-notice="apt_notice_01"]')
          .getByRole('button', { name: '知道了' })
          .click(),
      then: (page) =>
        expect(page.locator('[data-takeover-notice]')).toHaveCount(1)
    }
  ];
  for (const [width, hand] of [
    [1280, '滑鼠'],
    [390, '手指，click 晚 25ms 到']
  ] as const)
    for (const { what, set, start, press: target = lower, then } of CASES)
      test(`${what} (${width}px)`, async ({ page }) => {
        const held = hold();
        await page.setViewportSize({ width, height: 800 });
        await mockReview(page, { role: 'manager', ...set?.(held) });
        if (what === 'a notice is put away')
          await page.route('**/acknowledge', async (route) => {
            await held.pass();
            await route.fallback();
          });
        await page.goto('/staff?calendarPilot=1');
        await expect(lower(page)).toBeVisible();
        await start(page);
        await held.waiting;
        await stillUnder(page, target(page), hand, held.letGo);
        await expect(
          page.getByRole('dialog', { name: '不新增忙碌時段？' })
        ).toBeVisible();
        await then(page);
      });

  /** 按著 target 時放行：它一步都不動，放開那一下也按在它上面。 */
  async function stillUnder(
    page: import('@playwright/test').Page,
    target: import('@playwright/test').Locator,
    hand: import('./support/press.js').Hand,
    letGo: () => void
  ) {
    const press = await pressOn(page, target, hand);
    const clicks = await watchClicks(page, target);
    const node = await target.elementHandle();
    const at = () =>
      node.evaluate((element) => {
        const { x, y } = element.getBoundingClientRect();
        return [element.isConnected, Math.round(x), Math.round(y)];
      });
    const before = await at();
    await press.down();
    letGo();
    // 答案到了、它引起的重讀也讀完，再隔兩個畫面：該畫的都畫了。
    for (let round = 0; round < 3; round += 1) {
      await expect.poll(() => reading.get(page)).toBe(0);
      await settle(page);
    }
    expect(await at()).toEqual(before);
    await press.up();
    await expect.poll(clicks).toEqual([true]);
  }

  for (const [width, hand] of [
    [1280, '滑鼠'],
    [390, '手指，click 晚 25ms 到']
  ] as const) {
    for (const [what, file, broken] of [
      ['the program of the steps', '**/modules/calendar-steps*.js', false],
      [
        'the program of the steps is missing',
        '**/modules/calendar-steps*.js',
        true
      ],
      ['the look of the steps', '**/calendar-steps*.css', false]
    ] as const)
      test(`${what} arrives (${width}px)`, async ({ page }) => {
        const held = hold();
        await page.setViewportSize({ width, height: 800 });
        await mockReview(page, {
          role: 'manager',
          candidatesGet: async (_count, route) => {
            await route.fulfill({
              json: [
                {
                  ...reviewCandidates()[0],
                  candidateId: 'cand_what_001',
                  kind: 'invalid_format',
                  displayLabel: '格式需修正',
                  validationErrors: ['title_format_invalid']
                },
                ...reviewCandidates()
              ]
            });
            return true;
          }
        });
        await page.route(file, async (route) => {
          await held.pass();
          await (broken ? route.abort() : route.fallback());
        });
        await page.goto('/staff?calendarPilot=1');
        const ask = page.locator('[data-ask="none"]');
        await ask.click();
        await held.waiting;
        await stillUnder(page, lower(page), hand, held.letGo);
        const own = page.getByRole('dialog', { name: '不新增忙碌時段？' });
        await expect(own).toBeVisible();
        if (broken)
          await expect(
            page.getByRole('button', { name: '重新整理頁面' })
          ).toBeVisible();
        // 已經有別的視窗開著，晚到的步驟單不蓋上去。
        else await expect(page.getByRole('dialog')).toHaveCount(1);
      });
  }

  test('a list that was read in time is not called unreadable after a long press', async ({
    page
  }) => {
    const held = hold();
    await page.clock.install();
    await mockReview(page, {
      role: 'manager',
      candidatesGet: async (count) => {
        if (count > 1) await held.pass();
        return false;
      },
      deliveryFailures: async (count, route) => {
        if (count > 1) await held.pass();
        await route.fulfill({ json: { items: [], truncated: false } });
        return true;
      }
    });
    await page.goto('/staff?calendarPilot=1');
    await expect(lower(page)).toBeVisible();
    await reload(page);
    await held.waiting;
    const press = await pressOn(page, lower(page), '滑鼠');
    await press.down();
    held.letGo();
    await expect.poll(() => reading.get(page)).toBe(0);
    await page.clock.runFor(3_000);
    await press.up();
    await page.clock.runFor(1_000);
    await expect(page.locator('[data-status-line]')).toHaveText(
      /已讀取最新的/u
    );
    await expect(page.getByText('目前讀不到')).toHaveCount(0);
  });

  // 滑鼠一按下去焦點就到了：黏在頂端的結果蓋住它的上半截時，放開才捲開。手指的焦點是放開
  // 之後才到。
  test('a button half under the result line stays put while the mouse is down', async ({
    page
  }) => {
    await page.setViewportSize({ width: 1280, height: 600 });
    await mockReview(page, { role: 'manager' });
    await page.goto('/staff?calendarPilot=1');
    await expect(lower(page)).toBeVisible();
    await reload(page);
    const line = page.locator('[data-status-line][data-tone]');
    await expect(line).toHaveText(/已讀取最新的/u);
    await settle(page);
    // 上緣要還在畫面裡：在畫面外的本來就不讓開。
    await lower(page).evaluate((node) =>
      window.scrollBy({
        top: Math.floor(node.getBoundingClientRect().top) - 2,
        behavior: 'instant'
      })
    );
    await settle(page);
    const top = () =>
      lower(page).evaluate((node) => node.getBoundingClientRect().top);
    const [box, cover] = [
      (await lower(page).boundingBox())!,
      (await line.boundingBox())!
    ];
    expect(cover.y + cover.height).toBeGreaterThan(box.y);
    expect(cover.y + cover.height).toBeLessThan(box.y + box.height - 8);
    await page.mouse.move(box.x + 20, box.y + box.height - 4);
    const clicks = await watchClicks(page, lower(page));
    await page.mouse.down();
    // 讓開要隔三個畫面才捲，多等幾個。
    for (let frame = 0; frame < 6; frame += 1) await settle(page);
    expect(await top()).toBe(box.y);
    await page.mouse.up();
    await expect.poll(clicks).toEqual([true]);
  });
});
