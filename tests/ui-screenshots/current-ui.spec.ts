import { expect, test, type Browser, type Page } from '@playwright/test';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { arch, platform, release } from 'node:os';
import process from 'node:process';
import { join } from 'node:path';

import {
  chooseNationality,
  fillBirthDate,
  submitBooking
} from '../e2e/support/patient.js';
import {
  STORAGE_KEY,
  createBooking,
  finishVisit,
  login,
  seedAppointmentCopies,
  showAllAppointments
} from '../e2e/support/workbench.js';

const PORT = 3211;
const BASE_URL = `http://127.0.0.1:${PORT}`;
// Keep the historical CP-01 identifier for the overwrite-denial fixture below.
const CAPTURE_DATE = '2026-09-29';
const EVIDENCE_ID = `ui-visual-cp01-${CAPTURE_DATE}`;
const FINDING_IDS = [
  'E5-01',
  'E5-02',
  'E5-03',
  'E5-04',
  'E5-05',
  'E5-06',
  'E5-07',
  'E5-08',
  'E5-09',
  'E5-10'
];
const EVIDENCE_ID_PATTERN = /^ui-visual-e5-[0-9]+-[0-9]+$/;
const SOURCE_REVISION_PATTERN = /^[0-9a-f]{40}$/;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const ALLOWED_PNG_CHUNKS = new Set([
  'IHDR',
  'PLTE',
  'IDAT',
  'IEND',
  'cHRM',
  'gAMA',
  'iCCP',
  'sBIT',
  'sRGB',
  'bKGD',
  'hIST',
  'pHYs',
  'sPLT',
  'tRNS'
]);
const PNG_METADATA_CHUNKS = new Set(['eXIf', 'tEXt', 'zTXt', 'iTXt', 'tIME']);
// 凍結的時鐘，讓合成狀態可重現。它**不是**擷取時間——兩者在 manifest 裡分開記錄，
// 正是為了不讓「畫面上顯示的日期」被誤讀成「這批圖是哪天拍的」。刻意沿用
// 2026-07-28 那批的值，讓兩批圖的合成資料落在同一個時間點，比對時只剩樣式差異。
const FIXED_TIME = '2026-07-29T01:00:00.000Z';
const LOCALE = 'zh-TW';
const TIME_ZONE = 'Asia/Taipei';
const THEME = 'warm';
const DEVICE_SCALE_FACTOR = 1;
const NORMALIZATION_STYLESHEET_PATH =
  '/__ui-reference-capture-normalization.css';
// Chromium 的 fullPage 截圖會把 fixed／sticky 元件畫在某個任意拼接片段上，甚至把
// 已移出 viewport 的 skip link 畫回頁面中央。參考圖要表達文件的完整資訊層級，
// 因此只在截圖合成時把這些元件放回文流；實際 sticky/focus 行為仍由 E2E 驗證。
const FULL_PAGE_CAPTURE_STYLE = `
  .skip-link:not(:focus-visible),
  .clinic-skip-link:not(:focus) {
    visibility: hidden !important;
  }
  .clinic-header,
  .patient-header,
  .workspace-nav,
  .status-banner,
  .status-message {
    position: static !important;
  }
`;
const repoRoot = process.cwd();
const playwrightVersion = (
  JSON.parse(
    readFileSync(
      join(repoRoot, 'node_modules', '@playwright', 'test', 'package.json'),
      'utf8'
    )
  ) as { version: string }
).version;

type Viewport = {
  width: number;
  height: number;
};

type ConsoleCounts = {
  errors: number;
  warnings: number;
  /** Known 404 of the CAL-PILOT client-config probe; see below. */
  expectedSyntheticProbe404s: number;
};

// 本機合成 runtime 沒有 API。工作臺啟動時的 CAL-PILOT 探測
// （apps/web/public/calendar-pilot-entry.js）收到非 2xx 就走合成模式，這是設計；
// 但 Chromium 會把該 404 記成 console error。只放行「這一個網址的 404」並把次數
// 寫進 manifest，其他任何錯誤仍讓擷取失敗。
const EXPECTED_SYNTHETIC_PROBE_PATH = '/v1/calendar-session/client-config';
const RESOURCE_404 =
  'Failed to load resource: the server responded with a status of 404 (Not Found)';

// `Permissions-Policy`（firebase.json）關掉的廣告功能裡，有四項新版 Chromium 已經移除，
// 每次載入各印一句警告。標頭要留著：舊版 Chrome 還認得，拿掉等於對那些人放寬。
// 只放行這四句，整句相符才算；其他警告仍讓擷取失敗。
// 版本是 2026-12-28 查 Chromium 各版的 permissions_policy_features.json5 得到的：
// 右邊那一版起不認得。計畫見 https://privacysandbox.google.com/blog/update-on-plans-for-privacy-sandbox-technologies
// 官方頁：Attribution Reporting https://chromestatus.com/feature/6320639375966208 ，
// Protected Audience（後兩項）https://chromestatus.com/feature/6552486106234880 ，
// Topics（browsing-topics）的移除頁沒查到。
const RETIRED_POLICY_FEATURES = [
  'browsing-topics', // 159
  'attribution-reporting', // 152
  'join-ad-interest-group', // 153
  'run-ad-auction' // 153
];
const EXPECTED_WARNINGS = RETIRED_POLICY_FEATURES.map(
  (feature) =>
    `Error with Permissions-Policy header: Unrecognized feature: '${feature}'.`
);

type CaptureEntry = {
  file: string;
  route: string;
  role: string;
  viewport: Viewport;
  deviceScaleFactor: number;
  state: string;
  captureKind: 'reference-full-page' | 'reference-viewport';
  sha256: string;
  consoleCounts: ConsoleCounts;
};

type Scenario = {
  file: string;
  route: string;
  role: string;
  viewport: Viewport;
  state: string;
  fullPage?: boolean;
  prepare: (page: Page) => Promise<void>;
};

type CaptureMetadata = {
  evidenceId: string;
  sourceRevision: string;
  captureDate: string;
};

const DESKTOP = { width: 1280, height: 900 };
const PHONE = { width: 375, height: 812 };

function resolveCaptureMetadata(
  evidenceId: string | undefined,
  sourceRevision: string | undefined
): CaptureMetadata {
  if (!evidenceId || !EVIDENCE_ID_PATTERN.test(evidenceId))
    throw new Error('capture requires a new ui-visual-e5 run ID');
  if (!sourceRevision || !SOURCE_REVISION_PATTERN.test(sourceRevision))
    throw new Error('capture requires the exact 40-character CI source SHA');
  return {
    evidenceId,
    sourceRevision,
    captureDate: new Date().toISOString().slice(0, 10)
  };
}

// shortcut: inspect PNG chunk framing and metadata, not CRC or pixel decoding; upgrade if decoding is required.
function inspectPng(bytes: Buffer): Viewport {
  if (!bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE))
    throw new Error('capture output is not a PNG');

  let offset = PNG_SIGNATURE.length;
  let width: number | undefined;
  let height: number | undefined;
  let hasImageData = false;
  let hasEnd = false;

  while (offset < bytes.length) {
    if (offset + 12 > bytes.length)
      throw new Error('PNG has a truncated chunk header');
    const chunkLength = bytes.readUInt32BE(offset);
    const chunkType = bytes.toString('ascii', offset + 4, offset + 8);
    const nextOffset = offset + 12 + chunkLength;
    if (nextOffset > bytes.length)
      throw new Error(`PNG ${chunkType} chunk is truncated`);
    if (PNG_METADATA_CHUNKS.has(chunkType))
      throw new Error(`PNG metadata chunk ${chunkType} is not allowed`);
    if (!ALLOWED_PNG_CHUNKS.has(chunkType))
      throw new Error(`PNG contains an unreviewed chunk ${chunkType}`);

    if (chunkType === 'IHDR') {
      if (
        offset !== PNG_SIGNATURE.length ||
        chunkLength !== 13 ||
        width !== undefined
      )
        throw new Error('PNG has an invalid IHDR');
      width = bytes.readUInt32BE(offset + 8);
      height = bytes.readUInt32BE(offset + 12);
    } else if (chunkType === 'IDAT') {
      if (width === undefined) throw new Error('PNG IDAT precedes IHDR');
      hasImageData = true;
    } else if (chunkType === 'IEND') {
      if (chunkLength !== 0 || nextOffset !== bytes.length)
        throw new Error('PNG has an invalid IEND or trailing bytes');
      hasEnd = true;
      break;
    }
    offset = nextOffset;
  }

  if (width === undefined || height === undefined || !hasImageData || !hasEnd)
    throw new Error('PNG is missing required image chunks');
  return { width, height };
}

function assertPngMatchesViewport(bytes: Buffer, viewport: Viewport): void {
  const dimensions = inspectPng(bytes);
  expect(dimensions.width).toBe(viewport.width);
  expect(dimensions.height).toBeGreaterThanOrEqual(viewport.height);
}

function validateManifestCoverage(
  captures: CaptureEntry[],
  expectedScenarios: Scenario[]
): void {
  const files = captures.map((capture) => capture.file);
  if (new Set(files).size !== files.length)
    throw new Error('manifest contains duplicate capture file references');
  if (captures.length !== expectedScenarios.length)
    throw new Error(
      'manifest capture count does not cover the expected scenarios'
    );

  const expectedFiles = expectedScenarios
    .map((scenario) => scenario.file)
    .sort();
  if (JSON.stringify([...files].sort()) !== JSON.stringify(expectedFiles))
    throw new Error(
      'manifest capture files do not exactly cover the scenarios'
    );

  for (const scenario of expectedScenarios) {
    const matching = captures.filter(
      (capture) => capture.file === scenario.file
    );
    const expectedKind =
      scenario.fullPage === false
        ? 'reference-viewport'
        : 'reference-full-page';
    if (
      matching.length !== 1 ||
      matching[0].route !== scenario.route ||
      matching[0].role !== scenario.role ||
      matching[0].state !== scenario.state ||
      matching[0].captureKind !== expectedKind ||
      matching[0].viewport.width !== scenario.viewport.width ||
      matching[0].viewport.height !== scenario.viewport.height ||
      matching[0].deviceScaleFactor !== DEVICE_SCALE_FACTOR ||
      !/^[0-9a-f]{64}$/.test(matching[0].sha256) ||
      matching[0].consoleCounts.errors !== 0 ||
      matching[0].consoleCounts.warnings !== 0 ||
      !Number.isInteger(matching[0].consoleCounts.expectedSyntheticProbe404s) ||
      matching[0].consoleCounts.expectedSyntheticProbe404s < 0
    )
      throw new Error(`manifest metadata is invalid for ${scenario.file}`);
  }
}

function makePngFixture(
  width: number,
  height: number,
  metadataChunk?: string
): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(data.length, 0);
    header.write(type, 4, 4, 'ascii');
    return Buffer.concat([header, data, Buffer.alloc(4)]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  return Buffer.concat([
    PNG_SIGNATURE,
    chunk('IHDR', header),
    ...(metadataChunk
      ? [chunk(metadataChunk, Buffer.from('synthetic metadata'))]
      : []),
    chunk('IDAT', Buffer.from([0])),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

function observeConsole(page: Page) {
  const errors: string[] = [];
  const warnings: string[] = [];
  const expectedProbe404s: string[] = [];

  page.on('console', (message) => {
    if (message.type() === 'error') {
      const url = message.location().url;
      if (
        message.text() === RESOURCE_404 &&
        url !== '' &&
        new URL(url).pathname === EXPECTED_SYNTHETIC_PROBE_PATH
      )
        expectedProbe404s.push(url);
      else errors.push(`${message.text()} @ ${url}`);
    }
    if (
      message.type() === 'warning' &&
      !EXPECTED_WARNINGS.includes(message.text())
    )
      warnings.push(message.text());
  });
  page.on('pageerror', (error) => {
    errors.push(`pageerror: ${error.message}`);
  });

  return { errors, warnings, expectedProbe404s };
}

async function resetLocalState(page: Page): Promise<void> {
  await page.goto('/staff');
  await page.evaluate((theme) => {
    window.localStorage.clear();
    window.localStorage.setItem('beauessence_theme', theme);
  }, THEME);
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', THEME);
}

async function decodeImages(page: Page): Promise<void> {
  await page.locator('img[src]').evaluateAll(async (images) => {
    await Promise.all(
      images.map(async (node) => {
        const image = node as HTMLImageElement;
        image.loading = 'eager';
        await image.decode();
        if (image.naturalWidth === 0 || image.naturalHeight === 0) {
          throw new Error(
            `Image did not decode: ${image.currentSrc || image.src}`
          );
        }
      })
    );
  });
}

async function settlePage(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle');
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise<void>((resolveFrame) => {
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => resolveFrame());
      });
    });
  });
  await decodeImages(page);
}

async function assertNoHorizontalOverflow(page: Page): Promise<void> {
  const dimensions = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth
  }));
  expect(
    dimensions.scrollWidth,
    `Horizontal overflow: ${JSON.stringify(dimensions)}`
  ).toBeLessThanOrEqual(dimensions.clientWidth + 1);
}

function assertConsoleClean(
  file: string,
  observed: ReturnType<typeof observeConsole>
): void {
  expect(observed.errors, `${file}: console/page errors`).toEqual([]);
  expect(observed.warnings, `${file}: console warnings`).toEqual([]);
}

async function prepareBookingStepOne(page: Page): Promise<void> {
  await page.goto('/booking');
  await expect(page.locator('[data-booking-type="initial"]')).toBeVisible();
  await expect(page.locator('[data-booking-step="1"]')).toBeVisible();
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  await expect(page.locator('#patient-title')).toBeVisible();
  await expect(page.locator('.booking-clinic-info')).toHaveCount(0);
  // 2026-10-19：頁首標誌與「回官網」連到官網，出口只有這兩處。
  await expect(page.locator('.patient-header .brand')).toHaveAttribute(
    'href',
    'https://www.beauessence.com.tw/'
  );
  await expect(
    page.locator('a[href="https://www.beauessence.com.tw/"]')
  ).toHaveCount(2);
  await expect(page.locator('a[href="/clinic/doctors"]')).toHaveCount(0);
  await expect(page.locator('a[href="/"]')).toHaveCount(0);
}

async function prepareBookingStepTwo(page: Page): Promise<void> {
  await prepareBookingStepOne(page);
  await page.locator('[data-booking-type="initial"]').click();
  await page.locator('#patient-services [data-service]').first().click();
  await expect(page.locator('[data-patient-slot]').first()).toBeVisible();
  await expect(page.locator('[data-booking-step="2"]')).toBeVisible();
  await expect(page.locator('#patient-hero')).toBeHidden();
  expect(
    await page.locator('#patient-slot-months [role="tab"]').count()
  ).toBeGreaterThanOrEqual(2);
}

async function prepareBookingTimeGroups(page: Page): Promise<void> {
  await prepareBookingStepTwo(page);
  let foundFullSaturday = false;
  const months = page.locator('#patient-slot-months [role="tab"]');
  for (
    let monthIndex = 0;
    monthIndex < (await months.count());
    monthIndex += 1
  ) {
    await months.nth(monthIndex).click();
    const saturdays = page
      .locator('#patient-slot-dates')
      .getByRole('tab', { name: '星期六' });
    for (
      let dateIndex = 0;
      dateIndex < (await saturdays.count());
      dateIndex += 1
    ) {
      await saturdays.nth(dateIndex).click();
      if ((await page.locator('.slot-period h4').count()) === 2) {
        foundFullSaturday = true;
        break;
      }
    }
    if (foundFullSaturday) break;
  }
  expect(foundFullSaturday).toBe(true);
  await expect(page.locator('.slot-period h4')).toHaveText(['上午', '下午']);
}

async function prepareFilledBookingDetails(page: Page): Promise<void> {
  await page.goto('/booking');
  await page.locator('[data-booking-type="initial"]').click();
  await page.locator('#patient-services [data-service]').first().click();
  await expect(page.locator('[data-patient-slot]').first()).toBeVisible();
  await page.locator('[data-patient-slot]').first().click();
  await expect(page.locator('#confirmation-heading')).toBeVisible();

  await page.locator('#patient-name').fill('合成截圖患者甲');
  await page.locator('#patient-phone').fill('0912345678');
  await fillBirthDate(page, { month: '05', day: '20' });
  await chooseNationality(page);
  await page.locator('[data-request-tag="same_day_procedure"]').check();
  await page
    .locator('#patient-note')
    .fill('合成截圖基準資料；禁止輸入真實病患資料。');
  await page.locator('#synthetic-confirmation').check();
  await expect(page.locator('[data-booking-step="3"]')).toBeVisible();
}

async function prepareBookingSuccess(page: Page): Promise<void> {
  await prepareFilledBookingDetails(page);
  await submitBooking(page);
  await expect(page.locator('[data-booking-result]')).toBeVisible();
  await expect(page.locator('#booking-complete-heading')).toHaveText(
    '預約已建立'
  );
}

async function prepareCancellationLookup(page: Page): Promise<void> {
  await prepareBookingSuccess(page);
  // 線上只查得到回診，所以把剛建立的那一筆改成回診再查。
  await page.evaluate((key) => {
    const state = JSON.parse(localStorage.getItem(key) ?? 'null');
    state.appointments.at(-1).bookingKind = 'follow_up';
    localStorage.setItem(key, JSON.stringify(state));
  }, STORAGE_KEY);
  await page.locator('#booking-management-open').click();
  await page.locator('#booking-lookup-phone').fill('0912345678');
  await page.locator('#booking-lookup-birth-month').fill('05');
  await page.locator('#booking-lookup-birth-day').fill('20');
  await page.locator('#booking-lookup-form button[type="submit"]').click();
  await expect(page.locator('.booking-lookup-card')).toBeVisible();
}

async function prepareEligibleCancellation(page: Page): Promise<void> {
  await prepareCancellationLookup(page);
  await page.locator('[data-managed-cancel]').click();
  await expect(page.locator('.confirm-dialog')).toBeVisible();
  await expect(page.locator('.confirm-dialog-message')).toContainText(
    '取消後，這個時間會開放給其他人約'
  );
}

async function prepareCancellationPhoneFallback(page: Page): Promise<void> {
  await prepareBookingSuccess(page);
  await page.evaluate((key) => {
    const state = JSON.parse(localStorage.getItem(key) ?? 'null');
    // 2026-09-07 起自助取消改為「當日 10:00 截止」（取代舊的 >20 分鐘規則）。
    // 與 patient-booking e2e 相同，用昨日同時刻確保截止已過且與擷取時刻無關。
    state.appointments.at(-1).startsAt = new Date(
      Date.now() - 26 * 60 * 60_000
    ).toISOString();
    localStorage.setItem(key, JSON.stringify(state));
  }, STORAGE_KEY);
  await page.locator('#booking-management-open').click();
  await page.locator('#booking-lookup-phone').fill('0912345678');
  await page.locator('#booking-lookup-birth-month').fill('05');
  await page.locator('#booking-lookup-birth-day').fill('20');
  await page.locator('#booking-lookup-form button[type="submit"]').click();
  await expect(page.locator('.booking-phone-fallback')).toBeVisible();
  await expect(page.locator('[data-managed-cancel]')).toHaveCount(0);
  // 第三步的診所聯絡區塊沿用了同一個 class（刻意重用已核可的樣式），所以
  // `.booking-cancel-contact` 現在會命中兩個元素——另一個雖然 hidden，CSS locator
  // 仍然算它，於是 strict mode 直接擋下。這裡要的是取消後備那一塊。
  await page
    .locator('.booking-cancel-contact:not(.patient-contact-options)')
    .scrollIntoViewIfNeeded();
  await expect(page.getByRole('link', { name: 'LINE' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Facebook' })).toBeVisible();
}

/**
 * 手機版成功結果頁。
 *
 * C5 在這裡壞過：showBookingResult 沿用 showStep(3) 留下的
 * data-booking-flow-step='3'，手機版「只留當下操作」的規則於是連結果頁一起命中，
 * 頁首與「查詢／取消回診」在 375px 消失。這個場景把修好的狀態固定成基準證據。
 */
async function prepareMobileSuccessHeader(page: Page): Promise<void> {
  await prepareBookingSuccess(page);
  await expect(page.locator('body')).toHaveAttribute(
    'data-booking-flow-step',
    'result'
  );
  await expect(page.locator('.patient-header')).toBeVisible();
  await expect(page.locator('#booking-management-open')).toBeVisible();
  await expect(page.locator('#theme-picker')).toBeVisible();
}

async function prepareCalendarEmpty(page: Page): Promise<void> {
  await login(page, 'admin', { fresh: false });
  await page.goto('/staff#week-section');
  await expect(page.locator('.wk-grid')).toBeVisible();
  await expect(page.locator('#week-view [data-week-event]')).toHaveCount(0);
}

async function prepareCalendarEvents(page: Page): Promise<void> {
  await login(page, 'admin', { fresh: false });
  await createBooking(page);
  await seedAppointmentCopies(page, 3);
  await page.goto('/staff#week-section');
  await expect(page.locator('.wk-grid')).toBeVisible();
  await expect(page.locator('#week-view [data-week-event]')).toHaveCount(3);
}

async function prepareCalendarOpenedException(page: Page): Promise<void> {
  await login(page, 'admin', { fresh: false });
  const expected = await page.evaluate((key) => {
    const state = JSON.parse(localStorage.getItem(key) ?? 'null');
    const firstSlot = [...state.slots].sort((left, right) =>
      String(left.startsAt).localeCompare(String(right.startsAt))
    )[0];
    const taipeiDate = new Date(
      Date.parse(firstSlot.startsAt) + 8 * 60 * 60_000
    )
      .toISOString()
      .slice(0, 10);
    const anchor = new Date(`${taipeiDate}T12:00:00Z`);
    const weekStart = new Date(
      anchor.getTime() - anchor.getUTCDay() * 24 * 60 * 60_000
    );
    const dateAt = (offset: number) =>
      new Date(weekStart.getTime() + offset * 24 * 60 * 60_000)
        .toISOString()
        .slice(0, 10);
    const openedDate = dateAt(1);
    const closedDate = dateAt(4);
    state.schedule.dateExceptions = [
      ...state.schedule.dateExceptions.filter(
        (entry) => ![openedDate, closedDate].includes(entry.date)
      ),
      {
        date: openedDate,
        kind: 'extra_open',
        intervals: [{ startLocalTime: '09:00', endLocalTime: '12:00' }]
      },
      { date: closedDate, kind: 'closed', intervals: [] }
    ];
    localStorage.setItem(key, JSON.stringify(state));
    return { openedDate, closedDate };
  }, STORAGE_KEY);
  await page.reload();
  await page.goto('/staff#week-section');
  const calendar = page.locator('.wk-grid');
  await expect(calendar).toBeVisible();
  await expect(calendar.locator('.wk-headcell')).toHaveCount(4);
  await expect(calendar.locator('.wk-extra')).toHaveText(['加開', '今天']);
  await expect(calendar.locator('.wk-axis')).toContainText('09:00');
  // 表頭日期寫成「7月27日」，與清單同一種寫法（E2b #3、ART-T8）。
  const monthDay = (date: string) =>
    `${Number(date.slice(5, 7))}月${Number(date.slice(8))}日`;
  await expect(
    calendar.locator(`[aria-label^="${monthDay(expected.openedDate)}（"]`)
  ).toHaveCount(1);
  await expect(
    calendar.locator(`[aria-label^="${monthDay(expected.closedDate)}（"]`)
  ).toHaveCount(0);
}

async function prepareFollowUpWithCase(page: Page): Promise<void> {
  await login(page, 'admin', { fresh: false });
  await createBooking(page);
  await showAllAppointments(page);

  const appointment = page.locator('[data-appointment-card]').first();
  await finishVisit(page, appointment);
  const form = page.locator('#follow-up-list [data-follow-up-form]').first();
  await expect(form).toBeVisible();
  await expect(form.locator('select[name="managerId"]')).toBeVisible();
}

async function preparePrivacyDialog(page: Page): Promise<void> {
  await prepareFilledBookingDetails(page);
  await page.locator('#open-privacy-policy').click();
  await expect(page.locator('.policy-dialog')).toBeVisible();
}

const scenarios: Scenario[] = [
  {
    file: 'workbench--weekly-calendar-empty--desktop-1280x900--warm.png',
    route: '/staff#week-section',
    role: 'admin',
    viewport: DESKTOP,
    state: 'four-open-date-columns-no-events',
    prepare: prepareCalendarEmpty
  },
  {
    file: 'workbench--weekly-calendar-opened-exception--desktop-1280x900--warm.png',
    route: '/staff#week-section',
    role: 'admin',
    viewport: DESKTOP,
    state: 'normally-closed-Monday-opened-and-Thursday-closed',
    prepare: prepareCalendarOpenedException
  },
  {
    file: 'workbench--weekly-calendar-events--desktop-1280x900--warm.png',
    route: '/staff#week-section',
    role: 'admin',
    viewport: DESKTOP,
    state: 'three-actual-synthetic-events',
    prepare: prepareCalendarEvents
  },
  {
    file: 'workbench--follow-up-case--desktop-1280x900--warm.png',
    route: '/staff#appointments-section',
    role: 'admin',
    viewport: DESKTOP,
    state: 'completed-visit-follow-up-with-case-manager-field',
    prepare: prepareFollowUpWithCase
  },
  {
    file: 'workbench--follow-up-case--phone-375x812--warm.png',
    route: '/staff#appointments-section',
    role: 'admin',
    viewport: PHONE,
    state: 'completed-visit-follow-up-with-case-manager-field',
    prepare: prepareFollowUpWithCase
  },
  {
    file: 'booking--step-1-true-top--desktop-1280x900--warm.png',
    route: '/booking',
    role: 'public',
    viewport: DESKTOP,
    state: 'step-1-true-page-top-booking-only-header',
    fullPage: false,
    prepare: prepareBookingStepOne
  },
  {
    file: 'booking--step-2--desktop-1280x900--warm.png',
    route: '/booking',
    role: 'public',
    viewport: DESKTOP,
    state: 'step-2-month-navigation-available-dates',
    prepare: prepareBookingStepTwo
  },
  {
    file: 'booking--step-2-time-groups--desktop-1280x900--warm.png',
    route: '/booking',
    role: 'public',
    viewport: DESKTOP,
    state: 'step-2-morning-midday-evening-columns',
    prepare: prepareBookingTimeGroups
  },
  {
    file: 'booking--step-2--phone-375x812--warm.png',
    route: '/booking',
    role: 'public',
    viewport: PHONE,
    state: 'step-2-contained-month-and-date-navigation',
    prepare: prepareBookingStepTwo
  },
  {
    file: 'booking--step-3--desktop-1280x900--warm.png',
    route: '/booking',
    role: 'public',
    viewport: DESKTOP,
    state: 'step-3-filled-two-semantic-columns',
    prepare: prepareFilledBookingDetails
  },
  {
    file: 'booking--step-3--phone-375x812--warm.png',
    route: '/booking',
    role: 'public',
    viewport: PHONE,
    state: 'step-3-filled-sections-stacked',
    prepare: prepareFilledBookingDetails
  },
  {
    file: 'booking--privacy-dialog-step-3--desktop-1280x900--warm.png',
    route: '/booking',
    role: 'public',
    viewport: DESKTOP,
    state: 'step-3-filled-policy-dialog-open',
    fullPage: false,
    prepare: preparePrivacyDialog
  },
  {
    file: 'booking--cancellation-lookup--desktop-1280x900--warm.png',
    route: '/booking',
    role: 'public',
    viewport: DESKTOP,
    state: 'dual-field-phone-birth-lookup-result',
    fullPage: false,
    prepare: prepareCancellationLookup
  },
  {
    file: 'booking--eligible-cancellation-confirmation--desktop-1280x900--warm.png',
    route: '/booking',
    role: 'public',
    viewport: DESKTOP,
    state: 'before-same-day-10am-cutoff-confirmation-open',
    fullPage: false,
    prepare: prepareEligibleCancellation
  },
  {
    file: 'booking--cancellation-phone-social-fallback--phone-375x812--warm.png',
    route: '/booking',
    role: 'public',
    viewport: PHONE,
    state: 'past-same-day-10am-cutoff-phone-primary-and-four-social-links',
    fullPage: false,
    prepare: prepareCancellationPhoneFallback
  },
  {
    file: 'booking--success-result--desktop-1280x900--warm.png',
    route: '/booking',
    role: 'public',
    viewport: DESKTOP,
    state: 'three-step-booking-success-result',
    fullPage: false,
    prepare: prepareBookingSuccess
  },
  {
    file: 'booking--success-header-restored--phone-375x812--warm.png',
    route: '/booking',
    role: 'public',
    viewport: PHONE,
    state: 'mobile-success-header-lookup-and-theme-restored',
    fullPage: false,
    prepare: prepareMobileSuccessHeader
  }
];

test('synthetic capture validators accept exact references and reject unsafe evidence', () => {
  const sha = 'a'.repeat(40);
  const metadata = resolveCaptureMetadata('ui-visual-e5-1234-1', sha);
  expect(metadata.sourceRevision).toBe(sha);
  expect(metadata.captureDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(FINDING_IDS).toEqual([
    'E5-01',
    'E5-02',
    'E5-03',
    'E5-04',
    'E5-05',
    'E5-06',
    'E5-07',
    'E5-08',
    'E5-09',
    'E5-10'
  ]);
  expect(() => resolveCaptureMetadata(EVIDENCE_ID, sha)).toThrow();
  expect(() => resolveCaptureMetadata('../ui-visual-e5-1234-1', sha)).toThrow();
  expect(() =>
    resolveCaptureMetadata(
      'ui-visual-e5-1234-1',
      'commit-containing-this-manifest'
    )
  ).toThrow();

  const captureFixture = (
    scenario: Scenario,
    sha256 = 'b'.repeat(64)
  ): CaptureEntry => ({
    file: scenario.file,
    route: scenario.route,
    role: scenario.role,
    viewport: scenario.viewport,
    deviceScaleFactor: DEVICE_SCALE_FACTOR,
    state: scenario.state,
    captureKind:
      scenario.fullPage === false
        ? 'reference-viewport'
        : 'reference-full-page',
    sha256,
    consoleCounts: {
      errors: 0,
      warnings: 0,
      expectedSyntheticProbe404s: 0
    }
  });
  const first = captureFixture(scenarios[0]);
  const second = captureFixture(scenarios[1], first.sha256);
  expect(() =>
    validateManifestCoverage([first, second], scenarios.slice(0, 2))
  ).not.toThrow();
  expect(() =>
    validateManifestCoverage([first, first], [scenarios[0]])
  ).toThrow(/duplicate/);
  expect(() =>
    validateManifestCoverage([first], scenarios.slice(0, 2))
  ).toThrow(/count/);
  expect(() =>
    validateManifestCoverage([{ ...first, route: '/wrong' }], [scenarios[0]])
  ).toThrow(/metadata/);
  expect(() =>
    validateManifestCoverage(
      [{ ...first, sha256: 'x'.repeat(64) }],
      [scenarios[0]]
    )
  ).toThrow(/metadata/);

  const framedPng = makePngFixture(DESKTOP.width, DESKTOP.height);
  const original = Buffer.from(framedPng);
  expect(inspectPng(framedPng)).toEqual(DESKTOP);
  expect(framedPng).toEqual(original);
  expect(() => inspectPng(framedPng.subarray(0, -1))).toThrow(/truncated/);
  expect(() => inspectPng(framedPng.subarray(0, -12))).toThrow(/missing/);
  expect(() =>
    inspectPng(makePngFixture(DESKTOP.width, DESKTOP.height, 'uNKn'))
  ).toThrow(/unreviewed/);
  expect(() =>
    assertPngMatchesViewport(makePngFixture(PHONE.width, PHONE.height), DESKTOP)
  ).toThrow();
  for (const chunk of PNG_METADATA_CHUNKS)
    expect(() =>
      inspectPng(makePngFixture(DESKTOP.width, DESKTOP.height, chunk))
    ).toThrow(/metadata chunk/);
});

async function captureScenario(
  browser: Browser,
  scenario: Scenario,
  outputDirectory: string
): Promise<CaptureEntry> {
  const context = await browser.newContext({
    baseURL: BASE_URL,
    viewport: scenario.viewport,
    deviceScaleFactor: DEVICE_SCALE_FACTOR,
    locale: LOCALE,
    timezoneId: TIME_ZONE,
    colorScheme: 'light',
    reducedMotion: 'reduce'
  });
  const page = await context.newPage();
  const observed = observeConsole(page);

  try {
    // CSP 刻意禁止 inline style。以同源、只存在於 Playwright route 的 stylesheet
    // 套用截圖正規化，才能同時保留 production CSP 與 console-errors=0 的證據。
    await page.route(`**${NORMALIZATION_STYLESHEET_PATH}`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'text/css; charset=utf-8',
        body: FULL_PAGE_CAPTURE_STYLE
      });
    });
    await page.clock.setFixedTime(FIXED_TIME);
    await resetLocalState(page);
    await scenario.prepare(page);
    await page.addStyleTag({
      url: `${BASE_URL}${NORMALIZATION_STYLESHEET_PATH}`
    });
    // 把游標移開，否則 `scenario.prepare` 最後一次點擊的位置會留下 `:hover`，
    // 而 hover 是有畫面的：`.button-primary:hover` 換成 `--accent-solid-strong`
    // （2026-12-03 M 起不再 `translateY(-1px)`，只換顏色）。2026-08-07 重拍時
    // 實際踩到——工作臺手機版的「到診」按鈕被拍成 `#0f4537`（hover）而不是 `#155c48`（預設），12457 個像素的差異
    // 看起來像是有人改了顏色 token，其實只是游標停在那裡。
    //
    // 基線是 approval artifact，把可控的非決定性留在裡面，之後每一次 diff 都要
    // 重新判斷一次「這是真的變更還是游標」。
    await page.mouse.move(-10, -10);
    await settlePage(page);
    await assertNoHorizontalOverflow(page);
    assertConsoleClean(scenario.file, observed);

    const outputPath = join(outputDirectory, scenario.file);
    const captureKind =
      scenario.fullPage === false
        ? 'reference-viewport'
        : 'reference-full-page';
    const originalBytes = await page.screenshot({
      path: outputPath,
      fullPage: scenario.fullPage ?? true,
      animations: 'disabled',
      caret: 'hide',
      scale: 'css'
    });

    await settlePage(page);
    assertConsoleClean(scenario.file, observed);
    const bytes = await readFile(outputPath);
    expect(bytes).toEqual(originalBytes);
    assertPngMatchesViewport(bytes, scenario.viewport);
    return {
      file: scenario.file,
      route: scenario.route,
      role: scenario.role,
      viewport: scenario.viewport,
      deviceScaleFactor: DEVICE_SCALE_FACTOR,
      state: scenario.state,
      captureKind,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      consoleCounts: {
        errors: observed.errors.length,
        warnings: observed.warnings.length,
        expectedSyntheticProbe404s: observed.expectedProbe404s.length
      }
    };
  } finally {
    await context.close();
  }
}

test('only the four retired policy features may warn', async ({ page }) => {
  const observed = observeConsole(page);
  const response = await page.goto('/booking');
  const policy = response!.headers()['permissions-policy']!;
  for (const feature of RETIRED_POLICY_FEATURES)
    expect(policy).toContain(`${feature}=()`);
  assertConsoleClean('/booking', observed);
  // 不認得的只是略過：同一個標頭裡的其他項目照樣關著。
  const allowed = await page.evaluate(() =>
    (
      document as unknown as {
        featurePolicy: { allowedFeatures(): string[] };
      }
    ).featurePolicy.allowedFeatures()
  );
  expect(allowed).toContain('fullscreen');
  for (const feature of ['camera', 'microphone', 'geolocation', 'payment'])
    expect(allowed).not.toContain(feature);

  const known = EXPECTED_WARNINGS[0]!;
  await page.route('**/one-more-feature', (route) =>
    route.fulfill({
      contentType: 'text/html',
      headers: { 'permissions-policy': `${policy}, synthetic-unknown=()` },
      body: `<script>console.warn(${JSON.stringify(`${known} `)}); console.warn('something else');</script>`
    })
  );
  await page.goto('/one-more-feature');
  await expect
    .poll(() => [...observed.warnings].sort())
    .toEqual(
      [
        known.replace(RETIRED_POLICY_FEATURES[0]!, 'synthetic-unknown'),
        `${known} `,
        'something else'
      ].sort()
    );
  expect(() => assertConsoleClean('/one-more-feature', observed)).toThrow(
    'console warnings'
  );
});

test('capture the current synthetic UI reference set', async ({ browser }) => {
  const metadata = resolveCaptureMetadata(
    process.env.UI_VISUAL_EVIDENCE_ID,
    process.env.UI_VISUAL_SOURCE_REVISION
  );
  const outputDirectory = join(
    repoRoot,
    'docs',
    'reviews',
    'assets',
    metadata.evidenceId
  );
  await mkdir(outputDirectory);

  const captures: CaptureEntry[] = [];
  for (const scenario of scenarios) {
    captures.push(await captureScenario(browser, scenario, outputDirectory));
  }
  validateManifestCoverage(captures, scenarios);

  const manifest = {
    schemaVersion: 1,
    evidenceId: metadata.evidenceId,
    findingIDs: FINDING_IDS,
    captureDate: metadata.captureDate,
    fixedTime: FIXED_TIME,
    sourceRevision: metadata.sourceRevision,
    referenceOnly: true,
    crossOsPixelGate: false,
    captureNormalization: [
      'Non-focused skip links are hidden to avoid Chromium full-page stitching artifacts.',
      'Sticky headers, navigation and status regions are rendered in document flow; their runtime behavior remains covered by E2E tests.'
    ],
    environment: {
      os: {
        platform: platform(),
        release: release(),
        architecture: arch()
      },
      browser: {
        name: 'chromium',
        version: browser.version()
      },
      playwright: playwrightVersion,
      locale: LOCALE,
      timezone: TIME_ZONE,
      theme: THEME,
      reducedMotion: 'reduce',
      workers: 1,
      serverPort: PORT
    },
    captures
  };

  await writeFile(
    join(outputDirectory, 'manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8'
  );

  const persistedManifest = JSON.parse(
    await readFile(join(outputDirectory, 'manifest.json'), 'utf8')
  ) as typeof manifest;
  expect(persistedManifest.evidenceId).toBe(metadata.evidenceId);
  expect(persistedManifest.findingIDs).toEqual(FINDING_IDS);
  expect(persistedManifest.sourceRevision).toBe(metadata.sourceRevision);
  validateManifestCoverage(persistedManifest.captures, scenarios);
  for (const capture of persistedManifest.captures) {
    const bytes = await readFile(join(outputDirectory, capture.file));
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(
      capture.sha256
    );
    assertPngMatchesViewport(bytes, capture.viewport);
  }

  const actualFiles = (await readdir(outputDirectory)).sort();
  const expectedFiles = [
    ...scenarios.map((scenario) => scenario.file),
    'manifest.json'
  ].sort();
  expect(actualFiles).toEqual(expectedFiles);
});
