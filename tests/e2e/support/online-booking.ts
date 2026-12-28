import type { Page } from '@playwright/test';

import { initialState } from '../../../apps/web/public/modules/state-schema.js';
import { styled } from './patient';
import { click, type Tap } from './tap';
import { expect } from './test';

// 線上預約頁的假 API 與走到第三步的共用步驟。電話、姓名、編號都是合成值。

export const NOW = '2027-01-06T14:05:00+08:00';

export type Slot = {
  slotId: string;
  kind: string;
  startsAt: string;
  available: boolean;
};
export type Answer = {
  status: number;
  code: string;
  /** 伺服器自己寫的句子；沒有就只有代碼。 */
  message?: string;
  /** 診所暫停線上預約：多帶一個標頭。 */
  paused?: boolean;
};
export const PAUSED: Answer = {
  status: 503,
  code: 'SERVICE_UNAVAILABLE',
  message: '目前暫停線上預約，請來電 02-2577-1314。',
  paused: true
};

/** 開診日（週三到週六）每天各一批時段；`skip` 可以拿掉某一天。 */
export function openSlots(
  from: string,
  days: number,
  skip: (day: string) => boolean = () => false
): Slot[] {
  const start = Date.parse(`${from}T00:00:00Z`);
  return Array.from({ length: days }, (_, index) =>
    new Date(start + index * 86_400_000).toISOString().slice(0, 10)
  )
    .filter((day) => {
      const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
      return weekday >= 3 && weekday <= 6 && !skip(day);
    })
    .flatMap((day) =>
      ['15:00', '16:00', '17:00'].flatMap((time) =>
        ['initial', 'follow_up'].map((kind) => ({
          slotId: `slot_${kind}_${day}_${time}`.replace(/[-:]/g, ''),
          kind,
          startsAt: new Date(`${day}T${time}:00+08:00`).toISOString(),
          available: true
        }))
      )
    );
}

/** 線上模式的假 API：`posts` 依序回答每次送出，用完就建立成功。 */
export async function openBooking(
  page: Page,
  {
    now = NOW,
    slots = openSlots('2027-01-06', 60),
    failReads = false,
    posts = []
  }: {
    now?: string;
    slots?: Slot[];
    failReads?: boolean;
    posts?: Answer[];
  } = {}
) {
  const booked = {
    appointmentId: 'appointment_synthetic_0042',
    status: 'confirmed',
    startsAt: '2027-01-14T07:00:00.000Z',
    endsAt: '2027-01-14T07:30:00.000Z',
    bookingKind: 'follow_up',
    slotId: 'slot_follow_up_20270114_1500'
  };
  const pending = [...posts];
  const sent: Record<string, unknown>[] = [];
  const reads = { fail: failReads };
  await page.clock.setFixedTime(new Date(now));
  await page.route('**/v1/**', (route) => {
    const { pathname } = new URL(route.request().url());
    const post = route.request().method() === 'POST';
    const error = (status: number, code: string) =>
      route.fulfill({ status, json: { error: { code } } });
    if (reads.fail) return error(503, 'SERVICE_UNAVAILABLE');
    if (pathname === '/v1/slots') return route.fulfill({ json: { slots } });
    if (pathname === '/v1/schedule')
      return route.fulfill({
        json: {
          publishedVersion: 1,
          publishedAt: '2026-12-01T00:00:00.000Z',
          schedule: initialState().schedule
        }
      });
    if (pathname === '/v1/return-lookup')
      return route.fulfill({
        json: {
          outcome: 'existing',
          sessionId: 'return_session_synthetic',
          appointmentId: booked.appointmentId,
          startsAt: booked.startsAt,
          maskedName: '測○甲',
          expiresAt: new Date(Date.parse(now) + 900_000).toISOString()
        }
      });
    if (pathname === `/v1/bookings/${booked.appointmentId}`)
      return route.fulfill({ json: booked });
    const moved = /^\/v1\/bookings\/([^/]+)\/reschedule$/.exec(pathname);
    if (moved !== null) {
      const slotId = route.request().postDataJSON().targetSlotId as string;
      const { startsAt } = slots.find((slot) => slot.slotId === slotId)!;
      return route.fulfill({
        json: { appointmentId: moved[1], status: 'confirmed', startsAt }
      });
    }
    if (pathname === '/v1/bookings' && post) {
      sent.push(route.request().postDataJSON());
      const answer = pending.shift();
      if (answer !== undefined)
        return route.fulfill({
          status: answer.status,
          ...(answer.paused
            ? { headers: { 'X-Clinic-Maintenance': 'on' } }
            : {}),
          json: { error: { code: answer.code, message: answer.message } }
        });
      const { slotId } = route.request().postDataJSON() as { slotId: string };
      const startsAt = slots.find((slot) => slot.slotId === slotId)!.startsAt;
      return route.fulfill({
        status: 201,
        json: {
          appointmentId: 'appointment_synthetic_0099',
          status: 'confirmed',
          startsAt,
          endsAt: new Date(Date.parse(startsAt) + 1_800_000).toISOString()
        }
      });
    }
    return error(404, 'NOT_FOUND');
  });
  await page.goto('/booking?internalTestBooking=1');
  await styled(page, 'patient-brand');
  return { sent, reads };
}

export async function fillLookup(page: Page, tap: Tap = click) {
  await page.locator('#booking-lookup-phone').fill('0912345678');
  await page.locator('#booking-lookup-birth-month').fill('05');
  await page.locator('#booking-lookup-birth-day').fill('20');
  await tap(page.locator('#booking-lookup-form button[type="submit"]'));
}
/** 查到醫師請他回診、還沒約的客人，按到第三步。 */
export async function toReturnForm(page: Page, tap: Tap = click) {
  await page.route('**/v1/return-lookup', (route) =>
    route.fulfill({
      json: {
        outcome: 'schedule',
        sessionId: 'return_session_synthetic',
        maskedName: '測○甲',
        expiresAt: new Date(Date.parse(NOW) + 900_000).toISOString()
      }
    })
  );
  await tap(page.locator('[data-booking-type="follow_up"]'));
  await fillLookup(page, tap);
  await tap(page.locator('[data-return-book]'));
  await tap(page.locator('[data-patient-slot]').first());
  await expect(page.locator('[data-booking-step="3"]')).toBeVisible();
  // 回診也要勾測試版那一格才能送出。
  const confirmation = page.locator('#synthetic-confirmation');
  if (tap === click) return confirmation.check();
  await tap(confirmation);
  await expect(confirmation).toBeChecked();
}
