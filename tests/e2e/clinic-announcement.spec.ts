import type { Page } from '@playwright/test';
import { expect, test } from './support/test';

import { initialState } from '../../apps/web/public/modules/state-schema.js';

type Reply = 'abort' | { status: number; json: unknown };

const PUBLISHED = {
  announcement: {
    title: '休診通知',
    body: '下週一休診。\n週二照常看診。',
    updatedAt: '2026-12-20T02:00:00.000Z'
  }
};

/** The isolated-test API is fail-closed on the packed dist server, so stub it. */
async function stubAnnouncement(page: Page, reply: Reply): Promise<string[]> {
  const asked: string[] = [];
  await page.route('**/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/v1/announcement') {
      asked.push(route.request().method());
      if (reply === 'abort') await route.abort();
      else await route.fulfill(reply);
      return;
    }
    if (path === '/v1/slots') {
      await route.fulfill({ json: { slots: [] } });
      return;
    }
    if (path === '/v1/schedule') {
      await route.fulfill({
        json: {
          publishedVersion: 1,
          publishedAt: '2030-01-01T00:00:00.000Z',
          schedule: initialState().schedule
        }
      });
      return;
    }
    await route.fulfill({
      status: 503,
      json: { error: { code: 'SERVICE_UNAVAILABLE' } }
    });
  });
  return asked;
}

async function openBooking(page: Page): Promise<void> {
  await page.goto('/booking?internalTestBooking=1');
  await expect(page.locator('#booking-management-open')).toBeEnabled();
}

const box = (page: Page) => page.locator('#patient-clinic-announcement');

async function bookingStillStarts(page: Page): Promise<void> {
  await page.locator('[data-booking-type="initial"]').click();
  await expect(
    page.locator('#patient-services [data-service]').first()
  ).toBeVisible();
}

test.describe('clinic announcement on the booking page', () => {
  test('shows a published announcement above the steps as plain text', async ({
    page
  }) => {
    await stubAnnouncement(page, {
      status: 200,
      json: {
        announcement: {
          ...PUBLISHED.announcement,
          body: '<b>下週一休診</b>\n週二照常'
        }
      }
    });
    await openBooking(page);
    await expect(box(page).locator('.clinic-announcement')).toBeVisible();
    await expect(box(page).locator('strong')).toHaveText('休診通知');
    // Markup stays characters, and each line is its own paragraph, with more
    // room between two of them than between two wrapped lines of one.
    await expect(box(page).locator('p')).toHaveText([
      '<b>下週一休診</b>',
      '週二照常'
    ]);
    const gap = await box(page)
      .locator('p')
      .evaluateAll(
        ([first, second]) =>
          second!.getBoundingClientRect().top -
          first!.getBoundingClientRect().bottom
      );
    expect(gap).toBeGreaterThanOrEqual(6);
    await expect(box(page).locator('b')).toHaveCount(0);
    const [announcementTop, stepperTop] = await Promise.all([
      box(page).evaluate((element) => element.getBoundingClientRect().top),
      page
        .locator('.booking-stepper')
        .evaluate((element) => element.getBoundingClientRect().top)
    ]);
    expect(announcementTop).toBeLessThan(stepperTop);
    // The test-environment notice stays as it was.
    await expect(page.locator('#patient-announcement')).toContainText(
      '線上預約測試中'
    );
    await bookingStillStarts(page);
  });

  for (const scrolled of [0, 120])
    test(`a late announcement never moves what a busy customer is on (scrolled ${scrolled}px)`, async ({
      page
    }) => {
      await page.setViewportSize({ width: 390, height: 700 });
      await stubAnnouncement(page, { status: 200, json: PUBLISHED });
      let release = (): void => undefined;
      const held = new Promise<void>((resolve) => (release = resolve));
      await page.route('**/v1/announcement', async (route) => {
        await held;
        await route.fulfill({ status: 200, json: PUBLISHED });
      });
      await openBooking(page);
      await bookingStillStarts(page);
      await page.evaluate((top) => window.scrollTo(0, top), scrolled);
      const top = () =>
        page
          .locator('.booking-stepper')
          .evaluate((element) => element.getBoundingClientRect().top);
      // The step change may still be scrolling; wait until it rests.
      let last = Number.NaN;
      await expect
        .poll(async () => {
          const previous = last;
          last = await top();
          return last === previous;
        })
        .toBe(true);
      const before = await top();
      release();
      await expect(box(page).locator('.clinic-announcement')).toHaveCount(1);
      await page.evaluate(
        () =>
          new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve))
          )
      );
      expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(1);
    });

  test('null shows nothing, not even an empty frame', async ({ page }) => {
    await stubAnnouncement(page, { status: 200, json: { announcement: null } });
    await openBooking(page);
    await expect(page.locator('.clinic-announcement')).toHaveCount(0);
    expect(await box(page).evaluate((element) => element.children.length)).toBe(
      0
    );
    expect(
      await box(page).evaluate(
        (element) => element.getBoundingClientRect().height
      )
    ).toBe(0);
    await bookingStillStarts(page);
  });

  for (const [name, reply] of [
    ['a 500', { status: 500, json: { error: { code: 'INTERNAL_ERROR' } } }],
    ['a refused connection', 'abort'],
    [
      'an answer of the wrong shape',
      { status: 200, json: 'not an announcement' }
    ]
  ] as Array<[string, Reply]>) {
    test(`${name} shows nothing and does not block booking`, async ({
      page
    }) => {
      await stubAnnouncement(page, reply);
      await openBooking(page);
      await expect(page.locator('.clinic-announcement')).toHaveCount(0);
      await expect(page.locator('#patient-announcement')).toContainText(
        '線上預約測試中'
      );
      await bookingStillStarts(page);
    });
  }

  test('the local mode never asks the server', async ({ page }) => {
    const asked = await stubAnnouncement(page, {
      status: 200,
      json: PUBLISHED
    });
    await page.goto('/booking');
    await expect(page.locator('#booking-management-open')).toBeEnabled();
    expect(asked).toEqual([]);
    await expect(page.locator('.clinic-announcement')).toHaveCount(0);
  });
});
