import { expect, type Page } from '@playwright/test';

import { click, tick, type Tap } from './tap.js';
import { STORAGE_KEY } from './workbench.js';

/**
 * 患者預約頁的共用操作。
 *
 * 生日自 2026-09-22 起只收月與日（BOOKING-MINIMIZATION-2026-09-22；介面規則書
 * R-7 的具名例外），所以「填生日」不是一句 `fill`。集中在這裡，是為了下一次
 * 欄位形狀再變時只有一個地方要改。
 */
export async function fillBirthDate(
  page: Page,
  { month, day }: { month: string; day: string }
): Promise<void> {
  await page.locator('#patient-birth-month').fill(month);
  await page.locator('#patient-birth-day').fill(day);
}

/** 國籍只分本國／外國，同一決定取代了身分證與護照欄。 */
export async function chooseNationality(
  page: Page,
  nationality: 'domestic' | 'foreign' = 'domestic',
  tap: Tap = click
): Promise<void> {
  await tick(page.locator(`#patient-nationality-${nationality}`), tap);
}

/**
 * 預約頁打開之後才載入的樣式檔：`patient-brand`（第二步起、錯誤與深色主題）、
 * `patient-managed`（查到預約之後）。量外觀之前先等它真的生效（載好了才有 `sheet`），
 * 機器慢的時候才不會量到還沒套上的樣子。
 */
export async function styled(
  page: Page,
  file: 'patient-brand' | 'patient-managed'
): Promise<void> {
  await expect
    .poll(() =>
      page
        .locator(`link[rel="stylesheet"][href*="${file}"]`)
        .evaluateAll((links) =>
          links.some((link) => (link as HTMLLinkElement).sheet !== null)
        )
    )
    .toBe(true);
}

/**
 * 送出預約並等到它**真的**建立完成。
 *
 * 不能等 `#booking-complete-heading` 的文字：「預約已建立」同時是 patient.html
 * 裡那個標題的**靜態預設值**，所以那個斷言在按下送出的瞬間就通過了，之後的步驟
 * 會跑在還沒寫進 localStorage 的狀態上（2026-07-27 實際踩到：讀出來是 null）。
 * `#booking-result` 的預約日期是成功處理器才填的，那才是真的訊號。
 */
export async function submitBooking(
  page: Page,
  tap: Tap = click
): Promise<void> {
  await tap(page.locator('#confirm-patient-booking'));
  await expect(page.locator('#booking-result')).toContainText(
    /\d{4}年\d{1,2}月\d{1,2}日/
  );
}

/**
 * 打開「查詢／取消回診」對話框並查出本人可管理的預約。
 *
 * 查詢必須用電話＋生日（月日）；這是患者自助表面，不是工作臺。
 */
export async function lookupBooking(
  page: Page,
  { phone, birth }: { phone: string; birth: { month: string; day: string } },
  tap: Tap = click
): Promise<void> {
  await tap(page.locator('#booking-management-open'));
  await page.locator('#booking-lookup-phone').fill(phone);
  await page.locator('#booking-lookup-birth-month').fill(birth.month);
  await page.locator('#booking-lookup-birth-day').fill(birth.day);
  await tap(page.locator('#booking-lookup-form button[type="submit"]'));
  await expect(page.locator('.booking-lookup-card')).toBeVisible();
  await styled(page, 'patient-managed');
}

/** 查到預約後查詢欄會收起來；要再查一次先按「查詢其他預約」。 */
export async function lookupAgain(page: Page): Promise<void> {
  await page.getByRole('button', { name: '查詢其他預約' }).click();
  await expect(page.locator('#booking-lookup-phone')).toBeFocused();
}

/** 讓需要走完取消／改期流程的案例不受 CI 實際執行時刻影響。 */
export async function makeLatestBookingSelfCancellable(
  page: Page
): Promise<void> {
  await page.evaluate((key) => {
    const next = JSON.parse(localStorage.getItem(key) ?? 'null');
    next.appointments.at(-1).startsAt = new Date(
      Date.now() + 24 * 60 * 60_000
    ).toISOString();
    localStorage.setItem(key, JSON.stringify(next));
  }, STORAGE_KEY);
}

/**
 * 改期完成，查詢卡也換成新的時間了。不能只等完成頁的標題：`makeLatestBookingSelfCancellable`
 * 先改過時間，查詢一讀到，標題就已經寫「預約已改期」；標題也比查詢卡早換好。
 */
export async function rescheduleDone(page: Page): Promise<void> {
  await expect(page.locator('#booking-lookup-status')).toContainText(
    '預約已改期，請以新的時間為準。'
  );
}

/**
 * 走完患者初次預約表單，留下一筆可查詢的合成預約。
 *
 * 品質掃描要的是「查詢對話框裡的改期控制」這個狀態，不是再驗一次建立流程。
 */
export async function createPatientInitialBooking(
  page: Page,
  {
    name,
    phone,
    birth
  }: {
    name: string;
    phone: string;
    birth: { month: string; day: string };
  },
  tap: Tap = click
): Promise<void> {
  await tap(page.locator('[data-booking-type="initial"]'));
  await tap(page.locator('#patient-services [data-service]').first());
  await tap(page.locator('[data-patient-slot]').first());
  await page.locator('#patient-name').fill(name);
  await page.locator('#patient-phone').fill(phone);
  await fillBirthDate(page, birth);
  await chooseNationality(page, 'domestic', tap);
  await tick(page.locator('#synthetic-confirmation'), tap);
  await submitBooking(page, tap);
}

/** 按「改期」，展開和第二步同一套的月曆（PATIENT-BOOKING-2026-12-25）。 */
export async function expandReschedule(
  page: Page,
  tap: Tap = click
): Promise<void> {
  const picker = page.locator('[data-managed-reschedule-slot]');
  if (!(await picker.isVisible()))
    await tap(page.locator('[data-managed-reschedule]'));
  await expect(picker.locator('[data-target-slot]').first()).toBeVisible();
}

/** 月曆裡全部可以改的時段（逐月逐日翻過一遍）。 */
export async function rescheduleTargets(page: Page): Promise<string[]> {
  await expandReschedule(page);
  const picker = page.locator('[data-managed-reschedule-slot]');
  const [months, dates] = [
    picker.locator('[data-slot-month]'),
    picker.locator('[data-slot-date]')
  ];
  const found: string[] = [];
  for (let month = 0; month < (await months.count()); month += 1) {
    await months.nth(month).click();
    for (let date = 0; date < (await dates.count()); date += 1) {
      await dates.nth(date).click();
      found.push(
        ...(await picker
          .locator('[data-target-slot]')
          .evaluateAll((slots) =>
            slots.map((slot) => (slot as HTMLElement).dataset['targetSlot']!)
          ))
      );
    }
  }
  return found;
}

/** 選一個新時段；按下時段就會跳出改期確認框。沒指定就選畫面上第一個，'last' 是最後一個。 */
export async function pickRescheduleSlot(
  page: Page,
  slotId?: string,
  tap: Tap = click
): Promise<void> {
  await expandReschedule(page, tap);
  const picker = page.locator('[data-managed-reschedule-slot]');
  if (slotId === 'last') {
    await tap(picker.locator('[data-slot-month]').last());
    await tap(picker.locator('[data-slot-date]').last());
    await tap(picker.locator('[data-target-slot]').last());
    return;
  }
  if (slotId === undefined) {
    await tap(picker.locator('[data-target-slot]').first());
    return;
  }
  const target = picker.locator(`[data-target-slot="${slotId}"]`);
  const [months, dates] = [
    picker.locator('[data-slot-month]'),
    picker.locator('[data-slot-date]')
  ];
  for (let month = 0; month < (await months.count()); month += 1) {
    if (await target.isVisible()) break;
    await tap(months.nth(month));
    for (let date = 0; date < (await dates.count()); date += 1) {
      if (await target.isVisible()) break;
      await tap(dates.nth(date));
    }
  }
  await tap(target);
}

/** 從空的預約頁開始：約一筆、查出來，看得到「改期」與「取消這筆預約」。 */
export async function openPatientRescheduleControls(page: Page): Promise<void> {
  await page.goto('/booking');
  await page.evaluate(() => window.localStorage.clear());
  await page.reload();
  await styled(page, 'patient-brand');
  await toRescheduleControls(page);
}

/** 同上，預約頁已經開好、是空的。 */
export async function toRescheduleControls(
  page: Page,
  tap: Tap = click
): Promise<void> {
  const identity = {
    name: '改期品質患者',
    phone: '0977000222',
    birth: { month: '04', day: '18' }
  };
  await createPatientInitialBooking(page, identity, tap);
  await makeLatestBookingSelfCancellable(page);
  await lookupBooking(page, identity, tap);
  await expect(page.locator('[data-managed-reschedule]')).toBeVisible();
}
