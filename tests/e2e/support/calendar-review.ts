import type { Locator, Page } from '@playwright/test';

/** 審核頁另外讀的兩份清單：「沒送到 Google 日曆」和「日曆改了要看一下」。 */
export const CALENDAR_NOTICE_LISTS =
  /^\/v1\/appointments\/calendar-(delivery-failures|takeover-notices)$/;

/**
 * 日曆審核頁的一張卡，用測試資料的標題找。卡片標題寫的是「發生什麼事」，不是事件
 * 標題，所以換成卡片上真的看得到的字；姓名與標題不放進 DOM 屬性。
 */
const SHOWN: Readonly<Record<string, string>> = {
  格式需修正: '這個事件要看一下',
  未對應事件: '這個事件找不到是哪位客人'
};

export const reviewCard = (page: Page, label: string) =>
  page.locator('[data-candidates] > li[data-candidate-id]').filter({
    hasText:
      SHOWN[label] ??
      (label.startsWith('忙碌：') ? `原因：${label.slice(3)}` : label)
  });

/** 卡片上「這是什麼？」的一列；開的是步驟單（modules/calendar-steps.js）。 */
export async function openSteps(
  page: Page,
  kind: '客人預約' | '忙碌' | '都不是',
  scope: Locator = page.locator('[data-candidates]')
) {
  await scope.locator('[data-ask]').filter({ hasText: kind }).click();
  const steps = page.getByRole('dialog', { name: kind });
  await steps.waitFor();
  return steps;
}

/** 「補上資料」：只有合成測試環境有，在「客人預約」的第一步下面。 */
export async function openCorrection(page: Page, scope?: Locator) {
  const steps = await openSteps(page, '客人預約', scope);
  await steps.getByRole('button', { name: '補上資料' }).click();
  return page.getByRole('dialog', { name: '補上資料' });
}
