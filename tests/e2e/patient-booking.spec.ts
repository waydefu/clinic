import { expect, test } from './support/test';
import {
  chooseNationality,
  fillBirthDate,
  createPatientInitialBooking,
  expandReschedule,
  lookupAgain,
  lookupBooking,
  makeLatestBookingSelfCancellable,
  openPatientRescheduleControls,
  pickRescheduleSlot,
  rescheduleDone,
  submitBooking,
  styled,
  toRescheduleControls
} from './support/patient';
import { press } from './support/tap';
import { STORAGE_KEY, login, waitForScrollIdle } from './support/workbench';
import { linesOf, pulledDown } from './support/line-breaks.js';
import { doubleText } from './support/text-size.js';

/** 讀出瀏覽器裡的合成狀態。斷言「送出去的東西真的存下來了」時用。 */
async function syntheticState(page: import('@playwright/test').Page) {
  return JSON.parse(
    await page.evaluate(
      (key) => window.localStorage.getItem(key) ?? 'null',
      STORAGE_KEY
    )
  );
}

/**
 * 元素裡的字排成幾行：以文字矩形的垂直中心分群（WebKit 會把同一行的拉丁字與中文
 * 拆成多個矩形）。不能用元素的 getClientRects().length：inline-block 永遠只有一個。
 */
function textLines(locator: import('@playwright/test').Locator) {
  return locator.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const centers = [...range.getClientRects()]
      .filter((rect) => rect.width > 0 && rect.height > 0)
      .map((rect) => (rect.top + rect.bottom) / 2)
      .sort((a, b) => a - b);
    return centers.filter(
      (center, index) => index === 0 || center - centers[index - 1]! > 10
    ).length;
  });
}

/**
 * 頁面與開著的對話框各自橫捲多少 px，以及超出視窗或所在對話框的前幾個元素（失敗時
 * 好找）。量的是捲動範圍，不是視覺：overflow: visible 撐出去的字也算。
 */
async function horizontalOverflow(page: import('@playwright/test').Page) {
  return page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const offenders = [...document.querySelectorAll('body *')]
      .filter((element) => {
        if (element.getClientRects().length === 0) return false;
        const rect = element.getBoundingClientRect();
        const dialog = element.parentElement?.closest('dialog[open]');
        const right = dialog
          ? dialog.getBoundingClientRect().left +
            dialog.clientLeft +
            dialog.clientWidth
          : width;
        return rect.width > 0 && rect.right > right + 0.5;
      })
      .slice(0, 6)
      .map(
        (element) =>
          `${element.tagName.toLowerCase()}.${String(element.className).replace(/\s+/g, '.')} ` +
          `${Math.round(element.getBoundingClientRect().right)} ` +
          `${(element.textContent ?? '').trim().slice(0, 16)}`
      );
    // 盒子沒超出、字超出（例如 WebKit 的 select 選項文字）時，offenders 抓不到：
    // 另列對話框裡 scrollWidth 比 clientWidth 大最多的幾個元素。
    const textOverflow = [...document.querySelectorAll('dialog[open] *')]
      .map((element) => ({
        element,
        excess: element.scrollWidth - element.clientWidth
      }))
      .filter(({ excess }) => excess > 1)
      .sort((a, b) => b.excess - a.excess)
      .slice(0, 4)
      .map(
        ({ element, excess }) =>
          `${element.tagName.toLowerCase()}.${String(element.className).replace(/\s+/g, '.')} +${excess}`
      );
    return {
      page: document.documentElement.scrollWidth - width,
      dialogs: [...document.querySelectorAll('dialog[open]')].map(
        (dialog) => dialog.scrollWidth - dialog.clientWidth
      ),
      offenders,
      textOverflow
    };
  });
}

/** 看得到的按鈕裡，標籤排成兩行以上的那幾顆（以文字矩形的垂直中心分行）。 */
async function wrappedButtons(page: import('@playwright/test').Page) {
  return page.evaluate(() =>
    [...document.querySelectorAll('.button, button, a.patient-management-open')]
      .filter((button) => button.getClientRects().length > 0)
      // 改期的日期格本來就是兩行：日期，下面小字「原本」。
      .filter((button) => button.querySelector('small') === null)
      .filter((button) => {
        const range = document.createRange();
        range.selectNodeContents(button);
        const centers = [...range.getClientRects()]
          .filter((rect) => rect.width > 0 && rect.height > 0)
          .map((rect) => (rect.top + rect.bottom) / 2)
          .sort((a, b) => a - b);
        return (
          centers.filter(
            (center, index) => index === 0 || center - centers[index - 1]! > 10
          ).length > 1
        );
      })
      .map((button) => (button.textContent ?? '').trim().replace(/\s+/g, ' '))
  );
}

// 患者端完整預約流程，跑在打包後的最終產物上。三個輸入步驟完成後顯示結果，
// 結果本身不是第四步。

test.describe('患者線上預約', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/booking');
    // 每條測試的瀏覽器一開始就是空的，不用清空再重新載入（webkit-leave-page.test.mjs）。
    await styled(page, 'patient-brand');
  });

  // 2026-11-15：頁尾門診時間把連續且同時段的星期合併，和頁首資訊卡同一種寫法。
  test('頁尾門診時間合併連續星期，不逐日重複', async ({ page }) => {
    const footer = page.locator('#patient-hours-footer');
    await expect(footer).toHaveText(
      /週三至週五 12:00–20:00\s+週六 10:00–18:00/
    );
    await expect(footer).not.toContainText('週四');
  });

  // P31：主管改了營業時間，標題下方的資訊卡要跟頁尾一起變，不能留著舊時間。
  test('標題下方的門診時間跟著已發布的營業時間', async ({ page }) => {
    const card = page.locator('.booking-facts li:first-child > span');
    await expect(card).toHaveText([
      '週三至週五 12:00–20:00',
      '週六 10:00–18:00'
    ]);
    // 第一次寫入才會把狀態存進 localStorage。
    await createPatientInitialBooking(page, {
      name: '門診時間患者',
      phone: '0977000333',
      birth: { month: '04', day: '18' }
    });
    await page.evaluate((key) => {
      const state = JSON.parse(window.localStorage.getItem(key)!);
      state.schedule.weeklyAvailability = [
        {
          weekday: 2,
          intervals: [{ startLocalTime: '13:00', endLocalTime: '17:00' }]
        }
      ];
      window.localStorage.setItem(key, JSON.stringify(state));
    }, STORAGE_KEY);
    await page.reload();
    await expect(card).toHaveText(['週二 13:00–17:00']);
    await expect(page.locator('#patient-hours-footer')).toHaveText(
      '週二 13:00–17:00'
    );
  });

  // Safari：整個換行的詞不能把前面那個字一起帶下去（「臺北市松山／區光復北路…」）。
  test('資訊卡的地址換行時，「區」留在上一行', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const address = page.locator('.booking-facts li:nth-child(2) > span');
    await expect(address).toBeVisible();
    expect(await pulledDown(address, '光復北路112號2樓')).toEqual([]);
  });

  // F-W12-11：頁尾在 600px 品牌與聯絡同列。
  test('600px 頁尾品牌與聯絡我們同一列', async ({ page }) => {
    await page.setViewportSize({ width: 600, height: 900 });
    const tops = await page
      .locator('.booking-footer__grid > div')
      .evaluateAll((els) =>
        els.slice(0, 2).map((el) => el.getBoundingClientRect().top)
      );
    expect(tops[0]).toBe(tops[1]);
  });

  // 12/9 實機：手機第二步卡片與頁尾之間不留大半個螢幕的空白；頁尾各欄橫排，不留右半邊空白。
  // 兩支電話能否同列取決於字型寬度（CI 的 DejaVu 比手機字型寬，會換行），只驗不超出畫面。
  test('手機第二步卡片緊接頁尾，頁尾各欄內容橫排', async ({ page }) => {
    // The gap only shows when the step-two card is shorter than the screen, so
    // pin a Friday afternoon whose first date has just a few slots left (the
    // wall clock would otherwise decide). Timers stay live.
    await page.clock.setFixedTime(new Date('2030-10-18T17:30:00+08:00'));
    await page.evaluate(() => window.localStorage.clear());
    await page.reload();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('[data-booking-type="initial"]').click();
    await page.locator('#patient-services [data-service]').first().click();
    await expect(page.locator('[data-booking-step="2"]')).toBeVisible();
    // Step one's full-screen minimum height is released a few frames after step
    // two appears (WebKit is slower); measure once it has been.
    await expect(page.locator('#patient-main')).toHaveCSS('min-height', '0px');
    const layout = await page.evaluate(() => {
      const box = (selector: string) =>
        document.querySelector(selector)!.getBoundingClientRect();
      const rem = parseFloat(
        getComputedStyle(document.documentElement).fontSize
      );
      const [privacy, theme] = [
        box('.booking-footer a[href="/privacy"]'),
        box('#theme-picker')
      ];
      return {
        gapRem:
          (box('footer.patient-footer').top -
            box('[data-booking-step="2"]').bottom) /
          rem,
        brandRow:
          box('.booking-footer__brand > img').bottom >
          box('.booking-footer .patient-credentials').top,
        phonesFit: [
          ...document.querySelectorAll('.booking-footer address a')
        ].every((el) => el.getBoundingClientRect().right <= window.innerWidth),
        privacyRow: privacy.bottom > theme.top,
        overflow: document.documentElement.scrollWidth > window.innerWidth
      };
    });
    expect(layout.gapRem).toBeLessThan(4);
    expect(layout).toMatchObject({
      brandRow: true,
      phonesFit: true,
      privacyRow: true,
      overflow: false
    });

    // 第三步同樣放掉一屏高；回到第一步要恢復（頁尾不在首屏內跳動）。
    const main = page.locator('#patient-main');
    await page.locator('[data-patient-slot]').first().click();
    await expect(page.locator('[data-booking-step="3"]')).toBeVisible();
    await expect(main).toHaveCSS('min-height', '0px');
    await page.locator('[data-booking-back="2"]').click();
    await page.locator('[data-booking-back="1"]').click();
    await expect(page.locator('[data-booking-step="1"]')).toBeVisible();
    await expect(main).not.toHaveCSS('min-height', '0px');
  });

  // F-W12-13／F-W12-14：手機第二步卡片不貼視窗頂；桌機窄欄的生日月日仍同列，600px 生日與國籍並排。
  test('手機卡片與頂端有間距；生日月日、國籍版面隨寬度', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('[data-booking-type="initial"]').click();
    await page.locator('#patient-services [data-service]').first().click();
    await expect(page.locator('[data-booking-step="2"]')).toBeVisible();
    // 量卡片在文件中的位置（頁首收起後它就是最上面的內容），不量捲動停在哪：
    // WebKit 換步驟的平滑捲動在自動化下會停在半路，main 上也一樣，與這個間距無關。
    const top = await page
      .locator('[data-booking-step="2"]')
      .evaluate((el) => el.getBoundingClientRect().top + window.scrollY);
    expect(top).toBeGreaterThanOrEqual(8);
    await page.locator('[data-patient-slot]').first().click();
    await expect(page.locator('[data-booking-step="3"]')).toBeVisible();
    const rows = async () =>
      page.evaluate(() => {
        const top = (id: string) =>
          document.getElementById(id)!.getBoundingClientRect().top;
        return {
          month: top('patient-birth-month'),
          day: top('patient-birth-day'),
          domestic: top('patient-nationality-domestic'),
          foreign: top('patient-nationality-foreign'),
          birth: document
            .getElementById('patient-birth-month')!
            .closest('fieldset')!
            .getBoundingClientRect().top,
          nationality: document
            .getElementById('patient-nationality-domestic')!
            .closest('fieldset')!
            .getBoundingClientRect().top,
          phone: document
            .getElementById('patient-phone')!
            .closest('label')!
            .getBoundingClientRect().top
        };
      });
    await page.setViewportSize({ width: 1280, height: 900 });
    let r = await rows();
    expect(r.month).toBe(r.day);
    expect(r.domestic).toBe(r.foreign);
    await page.setViewportSize({ width: 600, height: 900 });
    r = await rows();
    // 電話怎麼填看國籍，兩題排在同一列；生日在下面自己一列（Q1）。
    expect(r.nationality).toBeLessThan(r.birth);
    expect(Math.abs(r.nationality - r.phone)).toBeLessThanOrEqual(1);
  });

  // 結果卡不得被捲到黏頂的頁首之下（減少動態時 padding-top 過渡曾讓它被蓋住 8px）。
  test('手機送出後結果卡不被頁首蓋住', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('[data-booking-type="initial"]').click();
    await page.locator('#patient-services [data-service]').first().click();
    await page.locator('[data-patient-slot]').first().click();
    await page.locator('#patient-name').fill('測試患者甲');
    await page.locator('#patient-phone').fill('0912345678');
    await fillBirthDate(page, { month: '05', day: '20' });
    await chooseNationality(page);
    await page.locator('#synthetic-confirmation').check();
    await page.locator('#confirm-patient-booking').click();
    await expect(page.locator('.booking-complete')).toBeVisible();
    await waitForScrollIdle(page);
    const { card, headerBottom } = await page.evaluate(() => ({
      card: document.querySelector('.booking-complete')!.getBoundingClientRect()
        .top,
      headerBottom: document
        .querySelector('.patient-header')!
        .getBoundingClientRect().bottom
    }));
    expect(card).toBeGreaterThanOrEqual(headerBottom);
  });

  // 2026-11-16：手機不放資訊卡，標題下要看得到求助電話；桌機有資訊卡就不重複。
  // 曾被 styles.css 手機版「標題帶最後一段隱藏」規則蓋掉，這裡守住。
  test('手機標題下看得到求助電話，桌機不重複', async ({ page }) => {
    const phone = page.locator('.booking-hero-phone');
    await expect(phone).toBeHidden();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(phone).toBeVisible();
    await expect(phone).toHaveText('需要協助請來電 02-2577-1314');
    await expect(phone.locator('a')).toHaveCount(0);
  });

  test('初次載入停在頁首，三步驟依序採指定的全寬版面', async ({ page }) => {
    // The three-month booking horizon spans four month tabs in mid-month.
    // At month end the first month's slots can all be past; wall-clock time
    // must not change the data assumed by this layout fixture. Keep timers live.
    await page.clock.setFixedTime(new Date('2030-10-15T09:00:00+08:00'));
    await page.evaluate(() => window.localStorage.clear());
    await page.reload();
    await expect(page.locator('#patient-title')).toBeVisible();
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    await expect(page.locator('[data-step-indicator]')).toHaveCount(3);
    await expect(page.locator('.booking-clinic-info')).toHaveCount(0);
    await expect(page.locator('.booking-choice-flow')).toBeVisible();
    await expect(page.locator('.booking-summary')).toHaveCount(0);

    const service = page.locator('#patient-services [data-service]').first();
    await service.click();
    await expect(page.locator('[data-booking-step="2"]')).toBeVisible();
    await expect(page.locator('#patient-hero')).toBeHidden();
    await expect(page.locator('.patient-header')).toBeVisible();
    await expect(page.locator('.booking-stepper')).toBeVisible();
    await expect(page.locator('#patient-preview-warning')).toBeHidden();
    await expect(page.locator('#patient-status')).toHaveClass(
      /visually-hidden/
    );
    expect(
      await page.locator('[data-booking-step="2"]').evaluate((panel) => {
        const actions = panel.querySelector('.booking-back-row');
        const title = panel.querySelector('.booking-panel-title');
        const middle = (node: Element) => {
          const box = node.getBoundingClientRect();
          return box.top + box.height / 2;
        };
        return {
          display: getComputedStyle(
            panel.querySelector('.booking-panel-heading')!
          ).display,
          offCentre: Math.round(Math.abs(middle(actions!) - middle(title!)))
        };
      })
    ).toEqual({ display: 'grid', offCentre: 0 });
    expect(
      await page.locator('#patient-slot-months [role="tab"]').count()
    ).toBeGreaterThanOrEqual(2);
    await expect(
      page.locator('#patient-slot-months [aria-selected="true"]')
    ).toHaveCount(1);
    await expect(
      page.locator('#patient-slot-dates [role="tab"]')
    ).not.toHaveCount(0);
    await expect(
      page.locator('#patient-slot-dates [aria-selected="true"]')
    ).toHaveCount(1);

    let foundFullSaturday = false;
    for (
      let index = 0;
      index < (await page.locator('#patient-slot-months [role="tab"]').count());
      index += 1
    ) {
      await page
        .locator('#patient-slot-months [role="tab"]')
        .nth(index)
        .click();
      const saturdayDates = page
        .locator('#patient-slot-dates')
        .getByRole('tab', { name: '星期六' });
      for (
        let dateIndex = 0;
        dateIndex < (await saturdayDates.count());
        dateIndex += 1
      ) {
        await saturdayDates.nth(dateIndex).click();
        if ((await page.locator('.slot-period h4').count()) === 2) {
          foundFullSaturday = true;
          break;
        }
      }
      if (foundFullSaturday) break;
    }
    expect(foundFullSaturday).toBe(true);
    await expect(page.locator('.slot-period h4')).toHaveText(['上午', '下午']);
    // 下午到 18 點前都算：16:30 不是「中午」，週六 18:00 前也沒有「晚上」。
    await expect(
      page
        .getByRole('region', { name: '下午時段' })
        .getByRole('button', { name: '16:30', exact: true })
    ).toBeVisible();
    const slot = page.locator('[data-patient-slot]').first();
    await slot.click();
    await expect(page.locator('[data-booking-step="3"]')).toBeVisible();
    await expect(page.locator('#patient-hero')).toBeHidden();
    await expect(page.locator('#patient-preview-warning')).toBeHidden();
    await expect(page.locator('#patient-status')).toHaveClass(
      /visually-hidden/
    );
    // 第三步：按鈕自己一行，標題在下面，和表單同一條左緣。
    const step = page.locator('[data-booking-step="3"]');
    const [actions, title] = [
      (await step.locator('.booking-back-row').boundingBox())!,
      (await step.locator('.booking-panel-title').boundingBox())!
    ];
    expect(title.y).toBeGreaterThanOrEqual(actions.y + actions.height);
    expect(title.x).toBe(actions.x);
    await expect(page.getByRole('button', { name: '上一步' })).toHaveCount(1);
    await expect(page.getByRole('button', { name: '重新開始' })).toBeVisible();
    await expect(page.locator('.patient-form-section')).toHaveCount(2);
    await expect(page.locator('#patient-identity-heading')).toBeVisible();
    await expect(page.locator('#visit-supplement-heading')).toBeVisible();
  });

  test('走完三步驟並建立一筆初診預約，完成顯示為結果', async ({ page }) => {
    // F-W12-09：載入時主區仍保有最小高度（頁尾不位移）；離開第 1 步後才放掉。
    await expect(page.locator('#patient-booking-app')).toBeVisible();
    expect(
      await page
        .locator('#patient-main')
        .evaluate((el) => getComputedStyle(el).minHeight)
    ).not.toBe('0px');
    // 步驟 1：選初診，再選第一個看診項目（選項目會前進到步驟 2）。
    await page.locator('[data-booking-type="initial"]').click();
    await page.locator('#patient-services [data-service]').first().click();

    // 步驟 2：選第一個可預約時段（選時段會前進到步驟 3）。
    await expect(page.locator('[data-patient-slot]').first()).toBeVisible();
    await page.locator('[data-patient-slot]').first().click();

    const contactLinks = page.locator('.patient-contact-link');
    await expect(contactLinks).toHaveCount(5);
    await expect(contactLinks.first()).toHaveText('02-2577-1314');
    await expect(contactLinks.nth(1)).toHaveAttribute(
      'href',
      'https://page.line.me/821tzbtx'
    );

    const socialLinks = page.locator(
      '.patient-contact-socials .patient-contact-link'
    );
    await expect(socialLinks).toHaveCount(4);
    expect(
      await socialLinks.evaluateAll((links) =>
        links.map((link) => ({
          ariaLabel: link.getAttribute('aria-label'),
          title: link.getAttribute('title')
        }))
      )
    ).toEqual([
      { ariaLabel: 'LINE', title: 'LINE' },
      { ariaLabel: 'Instagram', title: 'Instagram' },
      { ariaLabel: 'Messenger', title: 'Messenger' },
      { ariaLabel: 'Facebook', title: 'Facebook' }
    ]);
    await expect(page.locator('.patient-contact-socials')).toHaveAttribute(
      'data-contact-layout',
      'icons'
    );
    await expect(socialLinks).toHaveText(['', '', '', '']);
    const socialBox = await socialLinks.first().boundingBox();
    expect(
      Math.abs((socialBox?.width ?? 0) - (socialBox?.height ?? 0))
    ).toBeLessThan(2);
    await socialLinks.first().hover();

    // 步驟 3：填基本資料，並勾選兩個各自獨立的確認——測試用的告知草稿已讀，
    // 以及「資料只留在本機」。前者不會建立正式同意紀錄。
    await page.locator('#patient-name').fill('測試患者甲');
    await page.locator('#patient-phone').fill('0912345678');
    await fillBirthDate(page, { month: '05', day: '20' });
    await chooseNationality(page);
    await page.locator('#synthetic-confirmation').check();
    await page.locator('#confirm-patient-booking').click();
    // 不驗「送出中…」那個瞬間狀態：斷言是點擊之後才開始輪詢，本機動作往往在
    // 輪詢開始前就結束了，於是變成間歇性紅燈。忙碌狀態的專屬測試在
    // workbench-lifecycle.spec.ts，用 MutationObserver 確定性地觀察。

    // 成功結果出現預約編號，但 stepper 仍只有三個輸入步驟。
    await expect(page.locator('#booking-complete-heading')).toHaveText(
      '預約已建立'
    );
    // F-W12-09：結果卡與頁尾之間不留大片空白（先等結果卡真的顯示再量）。
    await expect(page.locator('[data-booking-result]')).toBeVisible();
    expect(
      await page.evaluate(() => {
        const card = document.querySelector('.booking-complete');
        const footer = document.querySelector('footer.patient-footer');
        const gap =
          footer!.getBoundingClientRect().top -
          card!.getBoundingClientRect().bottom;
        return (
          gap / parseFloat(getComputedStyle(document.documentElement).fontSize)
        );
      })
    ).toBeLessThan(8);
    // 員工與患者畫面不顯示亂碼編號：成功區塊與訊息只有日期時間與療程。
    await expect(page.locator('#booking-result')).toContainText(
      /\d{4}年\d{1,2}月\d{1,2}日/
    );
    await expect(page.locator('#booking-result')).not.toContainText(
      'appointment_'
    );
    await expect(page.locator('#patient-submit-status')).not.toContainText(
      'appointment_'
    );
    await expect(page.locator('[data-booking-result]')).toBeVisible();
    await expect(page.locator('[data-step-indicator]')).toHaveCount(3);
    await expect(page.locator('[data-booking-step="4"]')).toHaveCount(0);
  });

  for (const remainingStartsAt of ['2030-11-01T09:00:00.000Z', undefined]) {
    const scenario = remainingStartsAt ? '轉下月' : '無時段';
    test(`月末最後時段：${scenario}，仍完成預約`, async ({ page }) => {
      const pageErrors: string[] = [];
      page.on('pageerror', (error) => pageErrors.push(error.message));
      await page.clock.setFixedTime(new Date('2030-10-30T09:00:00+08:00'));
      await login(page);
      await page.evaluate(
        ({ key, remainingStartsAt }) => {
          const snapshot = JSON.parse(localStorage.getItem(key)!);
          const template = snapshot.slots.find(
            (slot: { kind: string }) => slot.kind === 'initial'
          );
          snapshot.appointments = [];
          snapshot.slots = [
            '2030-10-31T09:00:00.000Z',
            ...(remainingStartsAt ? [remainingStartsAt] : [])
          ].map((startsAt, index) => ({
            ...template,
            id: `slot_month_fallback_${index}`,
            startsAt,
            endsAt: new Date(Date.parse(startsAt) + 30 * 60_000).toISOString()
          }));
          localStorage.setItem(key, JSON.stringify(snapshot));
        },
        { key: STORAGE_KEY, remainingStartsAt }
      );
      await page.goto('/booking');
      await page.locator('[data-booking-type="initial"]').click();
      await page.locator('#patient-services [data-service]').first().click();
      await expect(
        page.locator('#patient-slot-months [aria-selected="true"]')
      ).toHaveAttribute('data-slot-month', '2030-10');
      await page.locator('[data-patient-slot]').first().click();
      await page.locator('#patient-name').fill('月份回歸合成患者');
      await page.locator('#patient-phone').fill('0977000555');
      await fillBirthDate(page, { month: '05', day: '20' });
      await chooseNationality(page);
      await page.locator('#synthetic-confirmation').check();
      await submitBooking(page);
      await expect(page.locator('[data-booking-result]')).toBeVisible();
      await expect(page.locator('body')).toHaveAttribute(
        'data-booking-flow-step',
        'result'
      );
      if (remainingStartsAt) {
        await expect(
          page.locator('#patient-slot-months [aria-selected="true"]')
        ).toHaveAttribute('data-slot-month', '2030-11');
        await expect(
          page.locator('#patient-slot-dates [aria-selected="true"]')
        ).toHaveAttribute('data-slot-date', '2030-11-01');
      } else {
        await expect(page.locator('#patient-slot-months button')).toHaveCount(
          0
        );
        await expect(page.locator('#patient-slots')).toContainText(
          '目前沒有可以約的時間，請來電'
        );
        await expect(page.locator('#active-slot-date-label')).toBeEmpty();
      }
      expect(pageErrors).toEqual([]);
    });
  }

  test('步驟三可重新開始並清除已選內容', async ({ page }) => {
    await page.locator('[data-booking-type="initial"]').click();
    const service = page.locator('#patient-services [data-service]').first();
    await service.click();
    await page.locator('[data-patient-slot]').first().click();
    await page.locator('#patient-name').fill('不應保留');

    // booking-5：已有輸入時先確認，「取消」是預設焦點；取消就什麼都不動。
    await page.getByRole('button', { name: '重新開始' }).click();
    const confirm = page.locator('.confirm-dialog');
    await expect(confirm).toBeVisible();
    await expect(confirm).toContainText('清除已填的資料並重新開始');
    await expect(confirm.getByRole('button', { name: '取消' })).toBeFocused();
    await confirm.getByRole('button', { name: '取消' }).click();
    await expect(page.locator('[data-booking-step="3"]')).toBeVisible();
    await expect(page.locator('#patient-name')).toHaveValue('不應保留');

    // 沒勾確認就送出會有紅字；重新開始後要一起收掉。
    await page.locator('#confirm-patient-booking').click();
    const unconfirmed = page.locator('#synthetic-confirmation-error');
    await expect(unconfirmed).toContainText('請勾選此項才能送出');

    await page.getByRole('button', { name: '重新開始' }).click();
    await confirm.getByRole('button', { name: '清除並重新開始' }).click();

    await expect(page.locator('[data-booking-step="1"]')).toBeVisible();
    await expect(page.locator('#patient-hero')).toBeVisible();
    await expect(service).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('#patient-name')).toHaveValue('');
    // 狀態文字要跟著更新，不能停在舊的「請選擇看診時段。」。
    await expect(page.locator('#patient-status')).toHaveText('已重新開始。');
    await expect(unconfirmed).toBeHidden();
    await expect(unconfirmed).toHaveText('');
    await expect(unconfirmed).toHaveAttribute('hidden', '');
  });

  test('步驟三沒有輸入時重新開始不再多問一次', async ({ page }) => {
    await page.locator('[data-booking-type="initial"]').click();
    await page.locator('#patient-services [data-service]').first().click();
    await page.locator('[data-patient-slot]').first().click();
    await page.getByRole('button', { name: '重新開始' }).click();
    await expect(page.locator('[data-booking-step="1"]')).toBeVisible();
    await expect(page.locator('.confirm-dialog')).toHaveCount(0);
  });

  // U1e：點社群連結離開後，手機可能把這個分頁收掉，回來時整頁重新載入。
  // 畫面驗收 12/18：1280 寬「健康資料」被拆成兩行，摘要卡和「測試版本」說明貼在一起。
  test('第三步：「或健康資料」不拆行，摘要卡和測試版本說明之間有間距', async ({
    page
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.locator('[data-booking-type="initial"]').click();
    await page.locator('#patient-services [data-service]').first().click();
    await page.locator('[data-patient-slot]').first().click();
    await expect(page.locator('#patient-name')).toBeVisible();
    const lines = () => linesOf(page, '#patient-note-hint', '或健康資料');
    expect(await lines()).toBe(1);
    // Safari 會為了行尾好看提早換行，曾把詞從中間斷開：各種寬度都量。
    for (const width of [320, 360, 375, 390, 430, 768, 1024]) {
      await page.setViewportSize({ width, height: 800 });
      expect(await lines(), `${width}px`).toBe(1);
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    const [summary, note] = await Promise.all([
      page.locator('#booking-confirmation-summary').boundingBox(),
      page.locator('#patient-test-note').boundingBox()
    ]);
    expect(note!.y - (summary!.y + summary!.height)).toBeGreaterThanOrEqual(
      7.5
    );
  });

  test('第三步重新載入後帶回項目與時段，個資不存進瀏覽器', async ({ page }) => {
    await page.locator('[data-booking-type="initial"]').click();
    await page.locator('#patient-services [data-service]').first().click();
    await page.locator('[data-slot-date]').last().click();
    await page.locator('[data-patient-slot]').last().click();
    const summary = await page
      .locator('#booking-confirmation-summary')
      .textContent();
    await page.locator('#patient-name').fill('林雅婷');
    await page.locator('#patient-phone').fill('0912345678');
    const stored = await page.evaluate(() =>
      JSON.stringify([{ ...sessionStorage }, { ...localStorage }])
    );
    expect(stored).not.toContain('林雅婷');
    expect(stored).not.toContain('0912345678');

    await page.reload();
    await expect(page.locator('[data-booking-step="3"]')).toBeVisible();
    await expect(page.locator('#booking-confirmation-summary')).toHaveText(
      summary ?? ''
    );
    await expect(page.locator('#patient-status')).toHaveText(
      '已帶回剛才選的時段。'
    );
    // 上一步停在原本那一天，選過的時段還標著。
    await page.locator('[data-booking-back="2"]').click();
    await expect(
      page.locator('[data-patient-slot][aria-pressed="true"]')
    ).toBeVisible();

    await page.locator('[data-patient-slot][aria-pressed="true"]').click();
    await page.getByRole('button', { name: '重新開始' }).click();
    const confirm = page.locator('.confirm-dialog');
    if (await confirm.isVisible())
      await confirm.getByRole('button', { name: '清除並重新開始' }).click();
    await expect(page.locator('[data-booking-step="1"]')).toBeVisible();
    await page.reload();
    await expect(page.locator('#patient-status')).toContainText('已載入');
    await expect(page.locator('[data-booking-step="1"]')).toBeVisible();
  });

  test('重新載入時選過的時段已不能預約，就回到選時段', async ({ page }) => {
    await page.locator('[data-booking-type="initial"]').click();
    await page.locator('#patient-services [data-service]').first().click();
    await page.locator('[data-patient-slot]').first().click();
    await page.evaluate(() => {
      const [service] = sessionStorage.getItem('bookingProgress')!.split(' ');
      sessionStorage.setItem('bookingProgress', `${service} slot_gone`);
    });
    await page.reload();
    await expect(page.locator('[data-booking-step="2"]')).toBeVisible();
    // web-patient-6：說明要在這一步看得到的地方。
    await expect(page.locator('#patient-read-status')).toBeVisible();
    await expect(page.locator('#patient-read-status')).toHaveText(
      '剛才選的時段已不能預約，請重新選擇。'
    );
  });

  test('第三步：送出按鈕滿版、最明顯，協助區塊在它後面', async ({ page }) => {
    for (const width of [320, 375]) {
      await page.setViewportSize({ width, height: 700 });
      await page.evaluate(() => sessionStorage.clear());
      await page.reload();
      await page.locator('[data-booking-type="initial"]').click();
      await page.locator('#patient-services [data-service]').first().click();
      await page.locator('[data-patient-slot]').first().click();
      const submit = page.locator('#confirm-patient-booking');
      const call = page.locator('#patient-contact-options a[href^="tel:"]');
      await expect(call).toBeVisible();
      const [form, button, help] = await Promise.all(
        [
          '#patient-booking-form',
          '#confirm-patient-booking',
          '#patient-contact-options'
        ].map((selector) => page.locator(selector).boundingBox())
      );
      expect(button!.width).toBeGreaterThanOrEqual(form!.width - 1);
      expect(help!.y).toBeGreaterThan(button!.y + button!.height);
      // 整步只有送出是主要按鈕。
      await expect(submit).toHaveClass(/button-primary/);
      await expect(
        page.locator('[data-booking-step="3"] .button-primary:visible')
      ).toHaveCount(1);
      // 四個社群圖示排同一列。
      const tops = await page
        .locator('.patient-contact-socials a')
        .evaluateAll((links) =>
          links.map((link) => Math.round(link.getBoundingClientRect().top))
        );
      expect(tops).toHaveLength(4);
      expect(new Set(tops).size).toBe(1);
      await expect(page.locator('body')).not.toContainText('電話末四碼');
    }
  });

  test('首屏標題上方的空白在 32 到 40px 之間', async ({ page }) => {
    for (const width of [320, 375, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await page.reload();
      await expect(page.locator('#patient-title')).toBeVisible();
      const gap = await page.evaluate(
        () =>
          document.querySelector('#patient-title')!.getBoundingClientRect()
            .top -
          document.querySelector('.patient-header')!.getBoundingClientRect()
            .bottom
      );
      expect(gap).toBeGreaterThanOrEqual(32);
      expect(gap).toBeLessThanOrEqual(40);
    }
  });

  // COMPLETE-PAGE-2026-12-26：姓名、地址、項目與健保卡說明都不寫在完成頁；健保卡
  // 說明改放進加到日曆的那一筆。
  test('完成頁不寫姓名、地址、項目與健保卡說明', async ({ page }) => {
    await createPatientInitialBooking(page, {
      name: '林雅婷',
      phone: '0912345678',
      birth: { month: '05', day: '20' }
    });
    await expect(page.locator('#booking-complete-heading')).toHaveText(
      '預約已建立'
    );
    await expect(page.locator('#booking-result')).toHaveText(
      /^\d{4}年\d{1,2}月\d{1,2}日 星期.\s*\d{1,2}:\d{2}$/
    );
    const card = page.locator('[data-booking-result]');
    await expect(card).not.toContainText(
      /林雅婷|光復北路|項目|止鼾|初診|健保卡|自費/
    );
    await expect(page.locator('#booking-complete-phone')).toContainText(
      '要更改或取消，請來電 02-2577-1314'
    );
    const details = new URL(
      (await page.locator('#add-to-google-calendar').getAttribute('href'))!
    ).searchParams.get('details');
    expect(details).toBe(
      '請帶健保卡。沒帶先付費，補卡再退。要更改或取消，請來電 02-2577-1314。'
    );
  });

  // web-patient-11：改對之後，按鈕旁不再說還有欄位要修正。
  test('欄位改對、勾選之後，「還沒送出」的說明會收掉', async ({ page }) => {
    await page.locator('[data-booking-type="initial"]').click();
    await page.locator('#patient-services [data-service]').first().click();
    await page.locator('[data-patient-slot]').first().click();
    const status = page.locator('#patient-submit-status');
    await page.locator('#confirm-patient-booking').click();
    await expect(status).toHaveText('還沒送出：請看欄位下面的提示。');
    // 測試版本沒勾也同一次標出來，焦點在第一個要改的欄位。
    const confirmation = page.locator('#synthetic-confirmation-error');
    await expect(confirmation).toContainText('請勾選此項才能送出');
    await expect(page.locator('#patient-name')).toBeFocused();
    await page.locator('#patient-name').fill('林雅婷');
    await expect(status).toBeVisible();
    await page.locator('#patient-phone').fill('0912345678');
    await fillBirthDate(page, { month: '05', day: '20' });
    await chooseNationality(page);
    // 還有一項沒勾：說明留著，標記也還在。
    await expect(status).toBeVisible();
    await expect(confirmation).toBeVisible();

    await page.locator('#confirm-patient-booking').click();
    await expect(status).toContainText('還沒送出：請先勾選');
    await page.locator('#patient-note').fill('第一次來');
    await expect(status).toBeVisible();
    await page.locator('#synthetic-confirmation').check();
    await expect(status).toBeHidden();
  });

  // F-W12-10：選時段步驟不寫時間規則，也沒有「目前選擇」方塊。
  test('選時段步驟沒有時間規則說明與目前選擇方塊', async ({ page }) => {
    await page.locator('[data-booking-type="initial"]').click();
    await page.locator('#patient-services [data-service]').first().click();
    await expect(page.locator('[data-booking-step="2"]')).toBeVisible();
    await expect(page.locator('#booking-context')).toHaveCount(0);
    await expect(page.locator('[data-booking-step="2"]')).not.toContainText(
      '目前選擇'
    );
    await expect(page.locator('#slot-choice-description')).toHaveCount(0);
  });

  // F-W12-15：查詢／取消回診裡打的電話與生日，不得出現在初診表單，也不得留在查詢視窗。
  test('查詢視窗填的電話與生日關閉後不殘留，也不進初診表單', async ({
    page
  }) => {
    await page.locator('#booking-management-open').click();
    await page.locator('#booking-lookup-phone').fill('0900111222');
    await page.locator('#booking-lookup-birth-month').fill('03');
    await page.locator('#booking-lookup-birth-day').fill('09');
    await page.locator('#booking-management-close').click();

    await page.locator('#booking-management-open').click();
    await expect(page.locator('#booking-lookup-phone')).toHaveValue('');
    await expect(page.locator('#booking-lookup-birth-month')).toHaveValue('');
    await expect(page.locator('#booking-lookup-birth-day')).toHaveValue('');
    await page.locator('#booking-management-close').click();

    await page.locator('[data-booking-type="initial"]').click();
    await page.locator('#patient-services [data-service]').first().click();
    await page.locator('[data-patient-slot]').first().click();
    await expect(page.locator('#patient-phone')).toHaveValue('');
    await expect(page.locator('#patient-birth-month')).toHaveValue('');
    await expect(page.locator('#patient-birth-day')).toHaveValue('');
  });

  // 2026-12-17（DEMO-REQUESTS-2026-12-14）：完成頁以日期時間為主，不再寫預約末碼、
  // 掛號別與療程，也沒有英文小標、「十分鐘」叮嚀與行事曆說明小字。
  test('成功頁只寫日期時間，拿掉的字不再出現', async ({ page }) => {
    await createPatientInitialBooking(page, {
      name: '末碼測試患者',
      phone: '0933000111',
      birth: { month: '03', day: '09' }
    });
    const result = page.locator('#booking-result');
    await expect(result).toHaveText(/星期.\s*\d{1,2}:\d{2}$/);
    const card = page.locator('[data-booking-result]');
    for (const removed of [
      '台北時間',
      '預約末碼',
      'BOOKING',
      '十分鐘',
      '若未加入行事曆',
      '行事曆項目只包含'
    ]) {
      await expect(card).not.toContainText(removed);
      await expect(page.locator('#patient-status')).not.toContainText(removed);
    }
    await expect(page.locator('#add-to-calendar')).toHaveCount(0);
    await expect(page.locator('#add-to-google-calendar')).toHaveClass(
      /button-primary/
    );
    // 按鈕上面只有這一句（COMPLETE-PAGE-2026-12-26），不說成診所或系統會提醒。
    await expect(card).not.toContainText('提醒您到診');
    await expect(page.locator('#booking-complete-reminder')).toHaveText(
      '加入 Google 日曆，當天就會有提醒'
    );
    // 時間是這一頁最大、最深色的字；日期與星期次之（粗體），年份是
    // 小字：量最內層真的有字的 span。
    const measured = await card.evaluate((root) => {
      const colorOf = (value: string) => {
        const probe = document.createElement('span');
        probe.style.color = value;
        document.body.append(probe);
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
      };
      const spans = [
        ...root.querySelectorAll<HTMLElement>('#booking-result strong span')
      ].filter((span) => span.children.length === 0);
      const size = (span: HTMLElement) =>
        parseFloat(getComputedStyle(span).fontSize);
      return {
        pieces: spans.map((span) => span.textContent),
        sizes: spans.map(size),
        colors: spans.map((span) => getComputedStyle(span).color),
        otherSizes: [
          ...root.querySelectorAll<HTMLElement>('h2, p, .button')
        ].map((element) => parseFloat(getComputedStyle(element).fontSize)),
        ink: colorOf('var(--ink)')
      };
    });
    expect(measured.pieces).toEqual([
      expect.stringMatching(/^\d{4}年$/),
      expect.stringMatching(/^\d{1,2}月\d{1,2}日$/),
      expect.stringMatching(/^星期./),
      expect.stringMatching(/^\d{1,2}:\d{2}$/)
    ]);
    const [year, day, weekday, time] = measured.sizes;
    expect(time).toBeGreaterThan(Math.max(...measured.otherSizes));
    expect(Math.min(day, weekday)).toBeGreaterThan(year);
    expect(measured.colors[1]).toBe(measured.ink);
    expect(measured.colors[3]).toBe(measured.ink);
  });

  // 2026-12-17 完成頁改版：時間是全頁最大的字，放大文字或窄螢幕時不能衝出自己的框，
  // 整頁量不到的溢出（字超出框、頁寬仍正常）也要抓（ART-P2）。
  for (const { name, width, height, zoom } of [
    { name: '390×844', width: 390, height: 844, zoom: '100%' },
    { name: '390×844 字級 200%', width: 390, height: 844, zoom: '200%' },
    { name: '320×568', width: 320, height: 568, zoom: '100%' },
    { name: '320×568 字級 200%', width: 320, height: 568, zoom: '200%' }
  ])
    test(`完成頁版面（${name}）：沒有橫捲、時間在框內、按鈕夠高、詞不切開`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height });
      if (zoom === '200%') await doubleText(page);
      await createPatientInitialBooking(page, {
        name: '版面測試患者',
        phone: '0933000333',
        birth: { month: '03', day: '09' }
      });
      const result = page.locator('#booking-result');
      await expect(result).toHaveText(/星期.\s*\d{1,2}:\d{2}$/);
      const layout = await page.evaluate(() => {
        const rect = (selector: string) =>
          document.querySelector(selector)!.getBoundingClientRect();
        const frame = rect('#booking-result');
        const pieces = [
          ...document.querySelectorAll<HTMLElement>('#booking-result span')
        ].filter((span) => span.children.length === 0);
        // 一個詞佔幾行：同一行的字，上緣相同。
        const linesOf = (selector: string, word: string) => {
          const walker = document.createTreeWalker(
            document.querySelector(selector)!,
            NodeFilter.SHOW_TEXT
          );
          while (walker.nextNode()) {
            const at = walker.currentNode.textContent!.indexOf(word);
            if (at < 0) continue;
            const range = document.createRange();
            range.setStart(walker.currentNode, at);
            range.setEnd(walker.currentNode, at + word.length);
            return new Set(
              [...range.getClientRects()].map((box) => Math.round(box.top))
            ).size;
          }
          return 0;
        };
        return {
          words: [
            linesOf('#add-to-google-calendar', 'Google'),
            linesOf('#booking-complete-phone', '取消'),
            linesOf('#booking-complete-phone', '02-2577-1314'),
            linesOf('#booking-complete-reminder', '當天就會有提醒')
          ],
          scroll:
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth,
          frame: { left: frame.left, right: frame.right },
          pieces: pieces.map((span) => {
            const box = span.getBoundingClientRect();
            return {
              text: span.textContent,
              left: box.left,
              right: box.right
            };
          }),
          primaryHeight: rect('#add-to-google-calendar').height
        };
      });
      expect(layout.scroll).toBeLessThanOrEqual(0);
      for (const piece of layout.pieces) {
        expect(piece.left, piece.text ?? '').toBeGreaterThanOrEqual(
          layout.frame.left - 0.5
        );
        expect(piece.right, piece.text ?? '').toBeLessThanOrEqual(
          layout.frame.right + 0.5
        );
      }
      expect(layout.primaryHeight).toBeGreaterThanOrEqual(44);
      expect(
        layout.words,
        '「Google」「取消」、電話與「當天就會有提醒」各在同一行'
      ).toEqual([1, 1, 1, 1]);
      await expect(page.locator('[data-booking-result]')).not.toContainText(
        '提醒您到診'
      );
    });

  // 初診不能在網頁更改或取消：完成頁只寫來電說明，不放查詢／取消鈕；再約一筆的
  // 按鈕寫明是替別人約，剛約好的人才不會以為那是改時間。
  test('初診完成頁寫來電說明，沒有查詢／取消鈕', async ({ page }) => {
    await createPatientInitialBooking(page, {
      name: '初診來電測試患者',
      phone: '0933000222',
      birth: { month: '03', day: '09' }
    });
    const note = page.locator('#booking-complete-phone');
    await expect(note).toContainText('要更改或取消，請來電 02-2577-1314');
    await expect(note.locator('a')).toHaveAttribute(
      'href',
      'tel:+886225771314'
    );
    await expect(page.locator('#booking-result-manage')).toBeHidden();
    await expect(page.locator('#book-another')).toHaveText('幫其他人預約');
  });

  // booking-A5＋booking-3＋booking-18：查詢卡的取消鈕、結果後的焦點、確認句。
  test('查詢卡：取消是危險外框鈕且排在改期之後；查詢、改期、取消後焦點在結果', async ({
    page
  }) => {
    // 每條測試開始前預約頁已經開好；約好、查詢的步驟由這個檔別的測試用真的滑鼠走。
    await toRescheduleControls(page, press);
    await expect(page.locator('.booking-lookup-card')).toBeFocused();

    const cancel = page.locator('[data-managed-cancel]');
    await expect(cancel).toHaveClass(/button-secondary/);
    await expect(cancel).not.toHaveClass(/button-primary/);
    const style = await cancel.evaluate((element) => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--danger)';
      document.body.append(probe);
      const danger = getComputedStyle(probe).color;
      probe.remove();
      const own = getComputedStyle(element);
      const query = getComputedStyle(
        document.querySelector('#booking-lookup-form button[type="submit"]')!
      );
      return {
        color: own.color,
        danger,
        background: own.backgroundColor,
        queryBackground: query.backgroundColor
      };
    });
    expect(style.color).toBe(style.danger);
    expect(style.background).not.toBe(style.queryBackground);
    const reschedule = (await page
      .locator('[data-managed-reschedule]')
      .boundingBox())!;
    const cancelBox = (await cancel.boundingBox())!;
    expect(
      cancelBox.y - (reschedule.y + reschedule.height)
    ).toBeGreaterThanOrEqual(16);

    // booking-18：確認句寫出原時段與項目。
    // 改到最晚的時段：最早的可能是今天，台北 10:00 後今天的預約不能線上取消（D-005），
    // 下面的取消鍵就不會出現，測試會隨執行時刻失敗。
    await pickRescheduleSlot(page, 'last');
    const confirm = page.locator('.confirm-dialog');
    await expect(confirm).toContainText(
      /原本：\d+月\d+日（.） \d{2}:\d{2} 的初診（.+）\s*改到：\d+月\d+日（.） \d{2}:\d{2}/
    );
    expect(await confirm.innerText()).not.toMatch(/ · |，？/);
    await expect(confirm).not.toContainText('，？');
    // booking-2：標題寫出動作，關閉鍵寫「不改期」。
    await expect(confirm.locator('.confirm-dialog-title')).toHaveText(
      '改期這筆預約？'
    );
    await expect(confirm.getByRole('button', { name: '不改期' })).toBeFocused();
    await confirm.getByRole('button', { name: '確認改期' }).click();
    await expect(page.locator('#booking-lookup-status')).toContainText(
      '預約已改期'
    );
    await expect(page.locator('.booking-lookup-card')).toBeFocused();

    await cancel.click();
    await expect(confirm).toContainText(
      /確定取消 \d+月\d+日（.） \d{2}:\d{2} 的初診（.+）？/
    );
    await confirm.getByRole('button', { name: '確認取消' }).click();
    await expect(page.locator('#booking-lookup-status')).toContainText(
      '預約已取消'
    );
    await expect(page.locator('.booking-lookup-card')).toBeFocused();
  });

  // booking-A2／A3／A9：手機首屏要露出第一個選項；成功狀態只給報讀器；
  // 摘要的日期與時間不拆行。四個寬度都量。
  for (const [width, height] of [
    [320, 568],
    [390, 664],
    [600, 800],
    [1280, 800]
  ] as const) {
    test(`版面 ${width}×${height}：首屏選項、狀態列不佔位、摘要日期不斷行`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height });
      await page.reload();
      await expect(page.locator('[data-booking-type="initial"]')).toBeEnabled();
      // 測試預覽那句併進公告帶，而且「勿填真實資料」仍在。
      const warning = page.locator('.patient-notice #patient-preview-warning');
      await expect(warning).toBeVisible();
      await expect(warning).toContainText('勿填真實患者或健康資料');
      // 成功狀態只給報讀器：不佔版面（absolute＋clip），文字仍在。
      const status = page.locator('#patient-status');
      await expect(status).toHaveClass(/visually-hidden/);
      expect(
        await status.evaluate((element) => getComputedStyle(element).position)
      ).toBe('absolute');
      await expect(status).toContainText('已載入診所發布的門診時段');
      if (width === 390)
        expect(
          await page
            .locator('[data-booking-type="initial"]')
            .evaluate((element) => element.getBoundingClientRect().bottom)
        ).toBeLessThanOrEqual(height);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth
        )
      ).toBeLessThanOrEqual(0);

      await page.locator('[data-booking-type="initial"]').click();
      await page.locator('#patient-services [data-service]').first().click();
      await page.locator('[data-patient-slot]').first().click();
      // 日期（「2026年12月3日 星期四」）與時間（「12:00」）各是一整塊。
      const blocks = page.locator('#booking-confirmation-summary .when');
      await expect(blocks.first()).toContainText(/\d{4}年\d{1,2}月\d{1,2}日/);
      await expect(blocks.nth(1)).toHaveText(/^\d{1,2}:\d{2}$/);
      expect({
        date: await textLines(blocks.first()),
        time: await textLines(blocks.nth(1))
      }).toEqual({ date: 1, time: 1 });
    });
  }

  // 盲測修正：320／390／600 寬的按鈕、電話、標頭、確認框、提示。
  for (const [width, height] of [
    [320, 568],
    [390, 664],
    [600, 800]
  ] as const) {
    test(`成功頁與確認框在 ${width}px：不拆字、電話不斷行、焦點不被頂列蓋住`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height });
      await page.reload();
      await expect(page.locator('[data-booking-type="initial"]')).toBeEnabled();
      const oneLine = (selector: string) =>
        textLines(page.locator(selector).first());
      // 頂列不透明（WebKit 的 backdrop blur 不可靠，半透明會透出文字）。
      expect(
        await page
          .locator('.patient-header')
          .evaluate((element) => getComputedStyle(element).backgroundImage)
      ).not.toMatch(/rgba|transparent|\/ ?0?\.\d/);
      if (width <= 768)
        expect(await oneLine('.booking-hero-phone .phone')).toBe(1);

      await page.locator('[data-booking-type="initial"]').click();
      await page.locator('#patient-services [data-service]').first().click();
      await page.locator('[data-patient-slot]').first().click();
      // 步驟三要有精簡的測試提示。
      await expect(page.locator('#patient-test-note')).toBeVisible();
      await expect(page.locator('#patient-test-note')).toContainText(
        '勿填真實'
      );
      await expect(
        page.locator('#patient-contact-options a[href^="tel:"]')
      ).toBeVisible();
      expect(await oneLine('#patient-contact-options a[href^="tel:"]')).toBe(1);

      // 重新開始確認框：按鈕不拆字，窄寬上下排列。
      await page.locator('#patient-name').fill('版面測試患者');
      await page.getByRole('button', { name: '重新開始' }).click();
      const confirm = page.locator('.confirm-dialog');
      // 確認框模組是點了才動態載入，evaluateAll 不會等它出現。
      await expect(confirm).toBeVisible();
      const boxes = await confirm.locator('button').evaluateAll((buttons) =>
        buttons.map((button) => {
          const rect = button.getBoundingClientRect();
          return { top: rect.top, height: rect.height };
        })
      );
      for (const box of boxes) expect(box.height).toBeLessThanOrEqual(56);
      if (width <= 480) expect(boxes[1]!.top).toBeGreaterThan(boxes[0]!.top);
      await confirm.getByRole('button', { name: '取消' }).click();

      await page.locator('#patient-name').fill('');
      await page.locator('#patient-phone').fill('0912345678');
      await fillBirthDate(page, { month: '05', day: '20' });
      await chooseNationality(page);
      await page.locator('#synthetic-confirmation').check();
      await page.locator('#patient-name').fill('版面測試患者');
      await submitBooking(page);

      const headerBottom = () =>
        page
          .locator('.patient-header')
          .evaluate((element) => element.getBoundingClientRect().bottom);
      await page.waitForTimeout(700);
      for (const selector of [
        '#booking-complete-mark',
        '#booking-complete-heading'
      ])
        expect(
          await page
            .locator(selector)
            .evaluate((element) => element.getBoundingClientRect().top)
        ).toBeGreaterThanOrEqual((await headerBottom()) - 1);
      await expect(page.locator('#booking-result')).not.toContainText(
        '預約末碼'
      );
      await expect(page.locator('#booking-complete-eyebrow')).toHaveCount(0);
      const heights = await page
        .locator('.booking-complete .actions .button:visible')
        .evaluateAll((buttons) =>
          buttons.map((button) => button.getBoundingClientRect().height)
        );
      expect(heights.length).toBeGreaterThanOrEqual(2);
      for (const value of heights) expect(value).toBeLessThanOrEqual(56);

      // 再預約一筆：標題回到頂列下方。
      await page.locator('#book-another').click();
      await page.waitForTimeout(700);
      expect(
        await page
          .locator('#booking-type-heading')
          .evaluate((element) => element.getBoundingClientRect().top)
      ).toBeGreaterThanOrEqual((await headerBottom()) - 1);
    });
  }

  // 一般動態（客人的預設）下換到第二步：WebKit 的捲動錨定曾經讓它捲過頭好幾百 px，
  // 標題與「返回」整個在畫面外。等捲動停了再量。
  for (const [width, height] of [
    [390, 664],
    [600, 800]
  ] as const) {
    for (const reducedMotion of ['no-preference', 'reduce'] as const) {
      test(`換到第二步，標題與「返回」停在畫面內（${width}px，${reducedMotion}）`, async ({
        page
      }) => {
        await page.emulateMedia({ reducedMotion });
        await page.setViewportSize({ width, height });
        await page.locator('[data-booking-type="initial"]').click();
        await page.locator('#patient-services [data-service]').first().click();
        const panel = page.locator('[data-booking-step="2"]');
        await expect(panel).toBeVisible();
        // 對齊的是步驟列、「第 2 步，共 3 步」、卡片裡看得到的最上面那一個，離它該停的
        // 位置差多少：1.25rem（20px）；它離頁面最上方不到 20px 時，捲到頂就是到位。
        const offBy = () =>
          panel.evaluate(
            (element) =>
              new Promise<number>((resolve) => {
                const top = () =>
                  Math.min(
                    ...[
                      ...document.querySelectorAll<HTMLElement>(
                        '.booking-stepper, [data-step-progress]'
                      ),
                      element as HTMLElement
                    ]
                      .filter((item) => item.offsetHeight > 0)
                      .map((item) => item.getBoundingClientRect().top)
                  );
                let last = window.scrollY;
                let still = 0;
                const look = () => {
                  still = window.scrollY === last ? still + 1 : 0;
                  last = window.scrollY;
                  if (still >= 20)
                    resolve(
                      Math.abs(top() - Math.min(20, top() + window.scrollY))
                    );
                  else requestAnimationFrame(look);
                };
                requestAnimationFrame(look);
              })
          );
        await expect.poll(offBy).toBeLessThanOrEqual(1);
        for (const item of [
          page.locator('#slot-choice-heading'),
          panel.locator('[data-booking-back]')
        ])
          await expect(item).toBeInViewport({ ratio: 1 });
      });
    }
  }

  // 按下去時欄位先失去焦點、跳出紅字，下面的東西跟著移動，放開時已經不在按鈕上，
  // 那一下就不算數。用沒有捲動錨定的瀏覽器（Safari 26 以前）的條件測。
  for (const width of [390, 1280]) {
    for (const touch of [false, true]) {
      test.describe(`填到一半直接按別的東西（${width}px，${touch ? '觸控' : '滑鼠'}）`, () => {
        test.use({ hasTouch: touch, viewport: { width, height: 844 } });

        const errors = ['name', 'nationality', 'phone', 'birth'].map(
          (field) => `#patient-${field}-error`
        );

        test.beforeEach(async ({ page }) => {
          await page.evaluate(() => {
            const sheet = new CSSStyleSheet();
            sheet.replaceSync(
              'html, body { overflow-anchor: none !important }'
            );
            document.adoptedStyleSheets = [
              ...document.adoptedStyleSheets,
              sheet
            ];
          });
          await page.locator('[data-booking-type="initial"]').click();
          await page
            .locator('#patient-services [data-service]')
            .first()
            .click();
          await page.locator('[data-patient-slot]').first().click();
          await waitForScrollIdle(page);
        });

        /** 在按下前量好的位置按一下，像真的手指：中途版面移動了也不會跟著改位置。 */
        const press = async (
          page: import('@playwright/test').Page,
          target: import('@playwright/test').Locator
        ) => {
          await target.scrollIntoViewIfNeeded();
          await waitForScrollIdle(page);
          const box = (await target.boundingBox())!;
          const point = [
            box.x + box.width / 2,
            box.y + box.height / 2
          ] as const;
          if (touch) await page.touchscreen.tap(...point);
          else await page.mouse.click(...point);
        };

        for (const [field, value] of [
          ['patient-name', ''],
          ['patient-phone', '123']
        ] as const)
          test(`${field} 填到一半按「送出預約」，第一下就標出所有錯誤`, async ({
            page
          }) => {
            await page.locator(`#${field}`).fill(value);
            await page.locator(`#${field}`).focus();
            await press(page, page.locator('#confirm-patient-booking'));
            for (const error of errors)
              await expect(page.locator(error)).toBeVisible();
            await expect(page.locator('#patient-name')).toBeFocused();
          });

        test('姓名空著直接選國籍，第一下就選到', async ({ page }) => {
          await page.locator('#patient-name').focus();
          await press(page, page.locator('#patient-nationality-foreign'));
          await expect(
            page.locator('#patient-nationality-foreign')
          ).toBeChecked();
          await expect(page.locator('#patient-name-error')).toBeVisible();
        });

        // 自動更正與部分輸入法到離開欄位才把字填進去，紅字也在那時才消失。
        for (const late of [false, true])
          test(`紅字改對後直接按「送出預約」，第一下就送出（${late ? '離開欄位才填入' : '打字當下填入'}）`, async ({
            page
          }) => {
            await chooseNationality(page);
            await page.locator('#patient-phone').fill('0912345678');
            await fillBirthDate(page, { month: '1', day: '1' });
            await page.locator('#synthetic-confirmation').check();
            const submit = page.locator('#confirm-patient-booking');
            await submit.click();
            await expect(page.locator('#patient-name-error')).toBeVisible();
            const name = page.locator('#patient-name');
            await expect(name).toBeFocused();
            if (late)
              await name.evaluate((input) =>
                input.addEventListener(
                  'blur',
                  () => {
                    (input as HTMLInputElement).value = '測試患者乙';
                    input.dispatchEvent(new Event('input', { bubbles: true }));
                  },
                  { capture: true, once: true }
                )
              );
            else await name.fill('測試患者乙');
            await press(page, submit);
            await expect(page.locator('[data-booking-result]')).toBeVisible();
          });
      });
    }
  }

  test('按住時不改版面，拖走或取消後補上提示；用 Tab 離開立刻提示', async ({
    page
  }) => {
    await page.locator('[data-booking-type="initial"]').click();
    await page.locator('#patient-services [data-service]').first().click();
    await page.locator('[data-patient-slot]').first().click();
    await waitForScrollIdle(page);
    const submit = page.locator('#confirm-patient-booking');
    const hold = async (field: string) => {
      await page.locator(`#${field}`).focus();
      await submit.scrollIntoViewIfNeeded();
      await submit.hover();
      await page.mouse.down();
      await expect(page.locator(`#${field}`)).not.toBeFocused();
    };

    await hold('patient-name');
    await expect(page.locator('#patient-name-error')).toBeHidden();
    await page.mouse.move(2, 2);
    await page.mouse.up();
    await expect(page.locator('#patient-name-error')).toBeVisible();

    await page.locator('#patient-phone').fill('123');
    await hold('patient-phone');
    await expect(page.locator('#patient-phone-error')).toBeHidden();
    await submit.dispatchEvent('pointercancel');
    await expect(page.locator('#patient-phone-error')).toBeVisible();
    await page.mouse.move(2, 2);
    await page.mouse.up();
    // 沒有送出：還沒碰過的欄位不標。
    await expect(page.locator('#patient-birth-error')).toBeHidden();

    await page.locator('#patient-birth-day').focus();
    await page.keyboard.press('Tab');
    await expect(page.locator('#patient-birth-error')).toBeVisible();
  });

  // M 留給 E3：患者頁的程式捲動經過 modules/scroll-motion.js。鍵盤換步驟不做捲動動畫
  // （booking-19）；減少動態時送出漏填也瞬間到位（web-booking-1-5，先前寫死 smooth）。
  // 包住三種捲動，記下每次的 behavior：哪一種都不能做動畫。
  for (const [width, height] of [
    [320, 568],
    [390, 664],
    [600, 800]
  ] as const) {
    test(`捲動 ${width}px：鍵盤換步驟與減少動態時的送出漏填都瞬間到位`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height });
      await page.locator('[data-booking-type="initial"]').click();
      await page.locator('#patient-services [data-service]').first().click();
      // 點看診項目會平滑捲到第二步。機器忙時這段捲動可能還沒停，會在下面的瞬間捲動
      // 之後繼續把頁面拉走；先等連續兩格畫面的捲動位置不變。
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              new Promise<boolean>((resolve) => {
                const before = window.scrollY;
                requestAnimationFrame(() =>
                  requestAnimationFrame(() =>
                    resolve(window.scrollY === before)
                  )
                );
              })
          )
        )
        .toBe(true);
      await page.evaluate(() => {
        const calls: Array<string | undefined> = [];
        (window as unknown as { scrollCalls: typeof calls }).scrollCalls =
          calls;
        for (const [owner, name] of [
          [window, 'scrollTo'],
          [window, 'scrollBy'],
          [Element.prototype, 'scrollIntoView']
        ] as [any, string][]) {
          const scroll = owner[name];
          owner[name] = function (options: ScrollToOptions) {
            calls.push(options.behavior);
            scroll.call(this, options);
          };
        }
        // 頁面加長，第二步面板才能捲到視窗上方：換到第三步時一定要捲。要立刻生效，不然頁面
        // 還很矮，換步驟收起第二步的瞬間會被瀏覽器夾回 0，第三步就不必捲了（減少動態只縮短
        // 過渡時，WebKit 418 次裡有 9 次；現在過渡整個關掉）。
        document.body.style.paddingBottom = '3000px';
        const panel = document.querySelector('[data-booking-step="2"]')!;
        window.scrollTo({
          top: panel.getBoundingClientRect().top + window.scrollY + 200,
          behavior: 'instant'
        });
        calls.length = 0;
      });
      const scrolls = () =>
        page.evaluate(() => ({
          calls: (window as unknown as { scrollCalls: string[] }).scrollCalls,
          y: window.scrollY,
          panelTop: document
            .querySelector('[data-booking-step="3"]')!
            .getBoundingClientRect().top,
          headerBottom: document
            .querySelector('.patient-header')!
            .getBoundingClientRect().bottom
        }));

      await page
        .locator('[data-patient-slot]')
        .first()
        .evaluate((element: HTMLElement) =>
          element.focus({ preventScroll: true })
        );
      await page.keyboard.press('Enter');
      await expect(page.locator('[data-booking-step="3"]')).toBeVisible();
      const keyboard = await scrolls();
      expect([...new Set(keyboard.calls)], JSON.stringify(keyboard)).toEqual([
        'instant'
      ]);
      expect(
        keyboard.panelTop,
        JSON.stringify(keyboard)
      ).toBeGreaterThanOrEqual(keyboard.headerBottom - 1);

      await page.emulateMedia({ reducedMotion: 'reduce' });
      const submitted = await page.evaluate(() => {
        const calls = (window as unknown as { scrollCalls: string[] })
          .scrollCalls;
        window.scrollTo({
          top: document.documentElement.scrollHeight,
          behavior: 'instant'
        });
        calls.length = 0;
        const before = window.scrollY;
        document
          .querySelector<HTMLFormElement>('#patient-booking-form')!
          .requestSubmit();
        const field = document.activeElement!.getBoundingClientRect();
        return {
          calls: [...calls],
          before,
          after: window.scrollY,
          fieldTop: field.top,
          fieldBottom: field.bottom,
          viewport: window.innerHeight
        };
      });
      expect([...new Set(submitted.calls)], JSON.stringify(submitted)).toEqual([
        'instant'
      ]);
      expect(submitted.after, JSON.stringify(submitted)).toBeLessThan(
        submitted.before
      );
      expect(submitted.fieldTop).toBeGreaterThanOrEqual(0);
      expect(submitted.fieldBottom).toBeLessThanOrEqual(submitted.viewport);
    });
  }

  // 改期的月曆在文字 200% 時不能把頁面或查詢視窗撐寬；日期多到排不下時只有日期那一格
  // 自己捲。字級用 CSSOM 放大：CSP 擋 <style>，addStyleTag 會靜默失敗、量到的仍是 100%。
  for (const [width, height] of [
    [320, 568],
    [390, 664],
    [600, 800]
  ] as const) {
    test(`改期月曆在 ${width}px、文字 200% 不撐寬查詢視窗`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height });
      await openPatientRescheduleControls(page);
      await expandReschedule(page);
      await doubleText(page);
      expect(
        await page.evaluate(() =>
          parseFloat(getComputedStyle(document.documentElement).fontSize)
        )
      ).toBe(32);
      const { page: wide, dialogs } = await horizontalOverflow(page);
      expect({ wide, dialogs }).toEqual({ wide: 0, dialogs: [0] });
    });
  }

  // #679 裁定 1：E3 為「不拆字」加的不換行，不能讓放大文字的窄螢幕橫捲（WCAG
  // 1.4.10）。一般字級時按鈕標籤各自一行；文字 200% 時才在必要處換行，成功頁、
  // 查詢對話框、取消與改期確認框、頁尾都不撐出頁面或對話框。字級用 CSSOM 放大
  // （CSP 擋 <style>），並確認根字級真的是 32px。
  for (const [width, height] of [
    [320, 568],
    [390, 664]
  ] as const) {
    test(`文字 200% 在 ${width}px：成功頁、查詢與確認框、頁尾都不橫捲；一般字級按鈕不換行`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height });
      await openPatientRescheduleControls(page);
      const confirm = page.locator('.confirm-dialog');
      const noScroll = async (state: string) => {
        const result = await horizontalOverflow(page);
        const message = `${state} ${JSON.stringify(result)}`;
        // soft：每個狀態都量完再一起報，修一輪就看得到全部。
        expect.soft(result.page, message).toBeLessThanOrEqual(0);
        for (const dialog of result.dialogs)
          expect.soft(dialog, message).toBeLessThanOrEqual(0);
      };
      const openCancel = async () => {
        await page.locator('[data-managed-cancel]').click();
        await expect(confirm).toBeVisible();
      };
      const openReschedule = async () => {
        await pickRescheduleSlot(page);
        await expect(confirm).toBeVisible();
      };

      // 一般字級：頁首、成功頁、查詢卡與兩種確認框的按鈕都只佔一行。
      expect(await wrappedButtons(page)).toEqual([]);
      await openCancel();
      expect(await wrappedButtons(page)).toEqual([]);
      await confirm.getByRole('button', { name: '保留預約' }).click();
      await openReschedule();
      expect(await wrappedButtons(page)).toEqual([]);
      await confirm.getByRole('button', { name: '不改期' }).click();
      await page.getByRole('button', { name: '返回', exact: true }).click();

      await doubleText(page);
      await noScroll('查詢對話框');
      // 對話框沒捲不代表沒超出：時間曾伸到卡片外 41px。
      expect
        .soft(
          await page.locator('.booking-lookup-card').evaluate((card) => {
            const edge = card.getBoundingClientRect().right;
            return [...card.querySelectorAll('.when > span')]
              .filter((part) => part.getBoundingClientRect().right > edge)
              .map((part) => part.textContent);
          })
        )
        .toEqual([]);
      await openCancel();
      await noScroll('取消確認框');
      await confirm.getByRole('button', { name: '保留預約' }).click();
      await openReschedule();
      await noScroll('改期確認框');
      await confirm.getByRole('button', { name: '不改期' }).click();
      await page.locator('#booking-management-close').click();
      await expect(page.locator('#booking-management-dialog')).toBeHidden();
      await page.locator('#patient-hours-footer').scrollIntoViewIfNeeded();
      await noScroll('成功頁與頁尾');
    });
  }

  // AUD-12：結果畫面的 .ics 與 Google 日曆網址讀的是建立當下的預約；改期後
  // 沒更新，患者加入行事曆的仍是舊時間。
  test('改期後結果畫面與兩種行事曆匯出都是新時間', async ({ page }) => {
    await page.locator('[data-booking-type="initial"]').click();
    await page.locator('#patient-services [data-service]').first().click();
    await page.locator('[data-patient-slot]').first().click();
    await page.locator('#patient-name').fill('改期匯出患者');
    await page.locator('#patient-phone').fill('0977000333');
    await fillBirthDate(page, { month: '04', day: '18' });
    await chooseNationality(page);
    await page.locator('#synthetic-confirmation').check();
    await submitBooking(page);

    const original = (await syntheticState(page)).appointments.at(-1);
    await makeLatestBookingSelfCancellable(page);
    await lookupBooking(page, {
      phone: '0977000333',
      birth: { month: '04', day: '18' }
    });
    await pickRescheduleSlot(page);
    await page.getByRole('button', { name: '確認改期' }).click();
    await rescheduleDone(page);
    await expect(page.locator('#booking-complete-heading')).toHaveText(
      '預約已改期'
    );

    const moved = (await syntheticState(page)).appointments.find(
      (item: { id: string }) => item.id === original.id
    );
    expect(moved.startsAt).not.toBe(original.startsAt);
    const stamp = (iso: string) =>
      new Date(iso)
        .toISOString()
        .replace(/[-:]/g, '')
        .replace(/\.\d{3}/, '');

    // 改期後和剛約好一樣精簡：標題寫已改期，下面只有改到的日期時間。
    await expect(page.locator('#booking-result')).toHaveText(
      /^\d{4}年\d{1,2}月\d{1,2}日 星期.\s*\d{1,2}:\d{2}$/
    );
    await expect(page.locator('[data-booking-result]')).not.toContainText(
      /改期匯出患者|光復北路|項目|止鼾|健保卡|預約末碼/
    );
    await expect(page.locator('#booking-complete-reminder')).toHaveText(
      '加入 Google 日曆，當天就會有提醒'
    );
    // 結果畫面顯示新時間（與查詢卡同一個格式）。
    const newWhen = await page
      .locator('.booking-lookup-card .booking-context strong')
      .innerText();
    await expect.soft(page.locator('#booking-result')).toContainText(newWhen);

    await page.locator('#booking-management-close').click();
    const href = await page
      .locator('#add-to-google-calendar')
      .getAttribute('href');
    expect
      .soft(new URL(href ?? '').searchParams.get('dates'))
      .toBe(`${stamp(moved.startsAt)}/${stamp(moved.startsAt)}`);
    expect.soft(href).not.toContain(stamp(original.startsAt));
  });

  // AUD-15 的本機模式對照：資料確實只在這台瀏覽器，三處告知維持原句。API 模式
  // 的對照在 internal-test-booking.spec.ts。
  test('本機模式的資料去向告知維持「只存在這台瀏覽器」', async ({ page }) => {
    await expect(page.locator('#patient-preview-warning')).toContainText(
      '測試資料只存本機瀏覽器'
    );
    await expect(page.locator('#patient-announcement')).toContainText(
      '輸入的資料只會留在您這台裝置的瀏覽器'
    );
    await expect(page.locator('#synthetic-confirmation-text')).toHaveText(
      '我了解此頁為測試版本，填寫的資料只會保存在我這台裝置的瀏覽器。'
    );
    await expect(page.locator('#patient-env-boundary')).toContainText(
      '資料只保存在本機瀏覽器'
    );
    await expect(page.locator('body')).not.toContainText('測試伺服器');
  });

  test('固定顯示合成資料邊界，鍵盤可完成預約與取消且不發出後端請求', async ({
    page
  }) => {
    const requests: Array<{ method: string; url: string }> = [];
    page.on('request', (request) => {
      requests.push({ method: request.method(), url: request.url() });
    });
    await page.reload();

    const noticeBoundary = page.locator('.patient-notice .environment-badge');
    await expect(noticeBoundary).toBeVisible();
    await expect(noticeBoundary).toContainText('LOCAL TEST ONLY');
    const dataBoundary = page.locator('.patient-data-boundary');
    await expect(dataBoundary).toBeVisible();
    await expect(dataBoundary).toContainText('勿填真實患者或健康資料');
    await expect(dataBoundary).toContainText('測試資料只存本機瀏覽器');
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute(
      'content',
      'noindex, nofollow'
    );

    const approvedFields = await page
      .locator(
        '#patient-booking-form input[id], #patient-booking-form textarea[id]'
      )
      .evaluateAll((fields) => fields.map((field) => field.id).sort());
    expect(approvedFields).toEqual(
      // BOOKING-MINIMIZATION-2026-09-22：不再有證件、健保卡意向、介紹人欄位。
      [
        'patient-birth-day',
        'patient-birth-month',
        'patient-name',
        'patient-nationality-domestic',
        'patient-nationality-foreign',
        'patient-note',
        'patient-phone',
        'synthetic-confirmation'
      ].sort()
    );

    const origin = new URL(page.url()).origin;
    expect(
      requests.filter((request) => new URL(request.url).origin !== origin)
    ).toEqual([]);
    expect(requests.filter((request) => request.method !== 'GET')).toEqual([]);
    requests.length = 0;

    // 測試預覽那句併進公告帶後，邊界說明不再等資料載入才出現；press 也不等
    // 按鈕啟用，所以明確等資料到齊（按鈕啟用）再用鍵盤操作。
    await expect(page.locator('[data-booking-type="initial"]')).toBeEnabled();
    await page.locator('[data-booking-type="initial"]').press('Enter');
    await expect(page.locator('[data-booking-type="initial"]')).toHaveAttribute(
      'aria-pressed',
      'true'
    );
    await page
      .locator('#patient-services [data-service]')
      .first()
      .press('Enter');
    await expect(page.locator('[data-booking-step="2"]')).toBeVisible();
    await page.locator('[data-patient-slot]').first().press('Enter');
    await expect(page.locator('[data-booking-step="3"]')).toBeVisible();
    await page.locator('#patient-name').fill('鍵盤合成患者');
    await page.locator('#patient-phone').fill('0900111222');
    await fillBirthDate(page, { month: '04', day: '18' });
    await chooseNationality(page);
    await page.locator('#synthetic-confirmation').check();
    await submitBooking(page);

    await expect(page.locator('#booking-complete-heading')).toHaveText(
      '預約已建立'
    );
    const persisted = await syntheticState(page);
    expect(persisted.appointments.at(-1)).toMatchObject({
      status: 'confirmed',
      bookingKind: 'initial'
    });

    await makeLatestBookingSelfCancellable(page);
    await lookupBooking(page, {
      phone: '0900111222',
      birth: { month: '04', day: '18' }
    });
    await page.evaluate((key) => {
      const original = window.localStorage.setItem.bind(window.localStorage);
      (window as any).__patientSaveCalls = 0;
      Storage.prototype.setItem = function (name, value) {
        if (name === key) (window as any).__patientSaveCalls += 1;
        return original(name, value);
      };
    }, STORAGE_KEY);
    await page.locator('[data-managed-cancel]').press('Enter');
    await page.locator('.confirm-dialog button.button-danger').click();
    await expect(page.locator('#booking-complete-heading')).toHaveText(
      '預約已取消'
    );
    expect((await syntheticState(page)).appointments.at(-1).status).toBe(
      'cancelled'
    );
    expect(await page.evaluate(() => (window as any).__patientSaveCalls)).toBe(
      1
    );
    // Back handling, result, confirmation dialog, contact and lookup cards load
    // their exact same-origin static assets lazily; none of those requests
    // carries patient fields. Keep denying every API, mutation, external
    // origin, query string or other network request.
    expect(
      requests.filter(({ method, url }) => {
        const target = new URL(url);
        return !(
          method === 'GET' &&
          target.origin === origin &&
          target.search === '' &&
          /^(?:\/modules\/(?:calendar-export|confirm-dialog|patient-booking-(?:cards|management)|patient-contact|patient-history|patient-managed-actions)(?:\.[a-f0-9]+)?\.js|\/patient-(?:brand|managed)(?:\.[a-f0-9]+)?\.css|\/assets\/booking-band(?:\.[a-f0-9]+)?\.svg)$/.test(
            target.pathname
          )
        );
      }),
      '建立與取消只能使用瀏覽器內的 synthetic store'
    ).toEqual([]);
  });

  test('同一時段的第二筆預約在寫入前被拒絕', async ({ page }) => {
    await page.locator('[data-booking-type="initial"]').click();
    await page.locator('#patient-services [data-service]').first().click();
    await page.locator('[data-patient-slot]').first().click();
    await page.locator('#patient-name').fill('時段衝突患者甲');
    await page.locator('#patient-phone').fill('0900222333');
    await fillBirthDate(page, { month: '09', day: '07' });
    await chooseNationality(page);
    await page.locator('#synthetic-confirmation').check();
    await submitBooking(page);

    const result = await page.evaluate(async (key) => {
      const storeUrl = performance
        .getEntriesByType('resource')
        .map((entry) => entry.name)
        .find((name) => /\/store\.[a-f0-9]+\.js$/.test(name));
      if (storeUrl === undefined)
        throw new Error('找不到打包後的 synthetic store module。');
      const { stagingRequest } = await import(storeUrl);
      const before = await stagingRequest('/state');
      const appointment = before.appointments.at(-1);
      const persistedBefore = window.localStorage.getItem(key);
      let message = '';
      try {
        await stagingRequest('/bookings', {
          method: 'POST',
          body: JSON.stringify({
            slotId: appointment.slotId,
            bookingKind: appointment.bookingKind,
            itemIds: appointment.itemIds,
            origin: 'patient',
            patient: {
              name: '時段衝突患者乙',
              phone: '0900333444',
              birthDate: '--10-08',
              nationality: 'domestic'
            }
          })
        });
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      const after = await stagingRequest('/state');
      const slot = after.slots.find((item) => item.id === appointment.slotId);
      return {
        message,
        persistedUnchanged:
          window.localStorage.getItem(key) === persistedBefore,
        beforeCounts: {
          appointments: before.appointments.length,
          patients: before.patients.length,
          auditEvents: before.auditEvents.length,
          outboxJobs: before.outboxJobs.length
        },
        afterCounts: {
          appointments: after.appointments.length,
          patients: after.patients.length,
          auditEvents: after.auditEvents.length,
          outboxJobs: after.outboxJobs.length
        },
        reservationId: slot?.reservationId,
        appointmentId: appointment.id
      };
    }, STORAGE_KEY);

    expect(result.message).toContain('此時段已無法預約');
    expect(result.persistedUnchanged).toBe(true);
    expect(result.afterCounts).toEqual(result.beforeCounts);
    expect(result.reservationId).toBe(result.appointmentId);
  });

  test('直接合成指令也不能建立三個月視窗以外的預約', async ({ page }) => {
    await page.locator('[data-booking-type="initial"]').click();
    await page.locator('#patient-services [data-service]').first().click();
    await page.locator('[data-patient-slot]').first().click();
    await page.locator('#patient-name').fill('邊界測試患者');
    await page.locator('#patient-phone').fill('0900555666');
    await fillBirthDate(page, { month: '05', day: '20' });
    await chooseNationality(page);
    await page.locator('#synthetic-confirmation').check();
    await submitBooking(page);

    const result = await page.evaluate(async (key) => {
      const storeUrl = performance
        .getEntriesByType('resource')
        .map((entry) => entry.name)
        .find((name) => /\/store\.[a-f0-9]+\.js$/.test(name));
      if (storeUrl === undefined) throw new Error('找不到 synthetic store。');
      const { stagingRequest } = await import(storeUrl);
      const state = await stagingRequest('/state');
      const appointment = state.appointments.at(-1);
      const sourceSlot = state.slots.find(
        (slot) => slot.id === appointment.slotId
      );
      const now = new Date(Date.now() + 8 * 60 * 60_000);
      const today = now.toISOString().slice(0, 10);
      const horizonUrl = performance
        .getEntriesByType('resource')
        .map((entry) => entry.name)
        .find((name) => /\/booking-horizon\.[a-f0-9]+\.js$/.test(name));
      if (horizonUrl === undefined)
        throw new Error('找不到出貨版 horizon 模組。');
      const { bookingHorizonEndExclusive } = await import(horizonUrl);
      const endExclusive: string = bookingHorizonEndExclusive(today);
      const outsideSlot = {
        ...sourceSlot,
        id: 'slot_window_outside_horizon',
        startsAt: new Date(`${endExclusive}T12:00:00+08:00`).toISOString(),
        reservationId: undefined
      };
      const persisted = JSON.parse(localStorage.getItem(key) ?? 'null');
      persisted.slots.push(outsideSlot);
      localStorage.setItem(key, JSON.stringify(persisted));
      const before = localStorage.getItem(key);
      let message = '';
      try {
        await stagingRequest('/bookings', {
          method: 'POST',
          body: JSON.stringify({
            slotId: outsideSlot.id,
            bookingKind: appointment.bookingKind,
            itemIds: appointment.itemIds,
            origin: 'patient',
            patient: {
              name: '越界測試患者',
              phone: '0900777888',
              birthDate: '--06-21',
              nationality: 'domestic'
            }
          })
        });
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      return {
        message,
        unchanged: before === localStorage.getItem(key)
      };
    }, STORAGE_KEY);

    expect(result.message).toContain('3 個月預約範圍');
    expect(result.unchanged).toBe(true);
  });

  test('查詢要求電話＋月日生日，錯誤身分只回通用失敗', async ({ page }) => {
    await page.locator('[data-booking-type="initial"]').click();
    await page.locator('#patient-services [data-service]').first().click();
    await page.locator('[data-patient-slot]').first().click();
    await page.locator('#patient-name').fill('查詢測試患者');
    await page.locator('#patient-phone').fill('0922555666');
    await fillBirthDate(page, { month: '07', day: '16' });
    await chooseNationality(page);
    await page.locator('#synthetic-confirmation').check();
    await submitBooking(page);

    await page.locator('#booking-management-open').click();
    const persisted = await page.evaluate(
      (key) => localStorage.getItem(key),
      STORAGE_KEY
    );
    // 電話漏填：錯誤與原本的格式提示都要連著。
    await page.locator('#booking-lookup-form button[type="submit"]').click();
    await expect(page.locator('#booking-lookup-phone')).toHaveAttribute(
      'aria-describedby',
      'booking-lookup-status booking-lookup-phone-hint'
    );
    await page.locator('#booking-lookup-phone').fill('0922555666');
    await page.locator('#booking-lookup-form button[type="submit"]').click();
    // booking-8：漏填在本地指出是哪一欄，設 aria-invalid 並把焦點移過去。
    await expect(page.locator('#booking-lookup-status')).toHaveText(
      '請填寫出生的月份。'
    );
    await expect(page.locator('#booking-lookup-birth-month')).toHaveAttribute(
      'aria-invalid',
      'true'
    );
    await expect(page.locator('#booking-lookup-birth-month')).toBeFocused();
    // N6：欄位指到錯誤訊息，報讀器讀得到原因。
    await expect(page.locator('#booking-lookup-birth-month')).toHaveAttribute(
      'aria-describedby',
      'booking-lookup-status'
    );
    await page.locator('#booking-lookup-birth-month').fill('07');
    await page.locator('#booking-lookup-form button[type="submit"]').click();
    await expect(page.locator('#booking-lookup-status')).toHaveText(
      '請填寫出生的日期。'
    );
    await expect(page.locator('#booking-lookup-birth-day')).toBeFocused();
    await expect(
      page.locator('#booking-lookup-birth-month')
    ).not.toHaveAttribute('aria-invalid', 'true');
    await page.locator('#booking-lookup-birth-day').fill('17');
    await page.locator('#booking-lookup-form button[type="submit"]').click();
    await expect(page.locator('#booking-lookup-status')).toHaveText(
      '找不到符合的預約。請再確認電話和生日。還是找不到，或約的是初診，請打電話給我們。打電話 02-2577-1314'
    );
    await expect(page.locator('.booking-lookup-card')).toHaveCount(0);
    expect(
      await page.evaluate((key) => localStorage.getItem(key), STORAGE_KEY)
    ).toBe(persisted);

    // 2026-09-22 起沒有證件查詢模式（BOOKING-MINIMIZATION-2026-09-22）。
    await expect(page.locator('[data-booking-lookup-mode]')).toHaveCount(0);
    await page.locator('#booking-lookup-birth-day').fill('16');
    await page.locator('#booking-lookup-form button[type="submit"]').click();
    await expect(page.locator('.booking-lookup-card')).toHaveCount(1);
    await expect(page.locator('.booking-lookup-card')).toContainText(
      '預約成立'
    );
    // A failed new lookup must never leave the former person's card/actions.
    await lookupAgain(page);
    await page.locator('#booking-lookup-birth-day').fill('');
    await page.locator('#booking-lookup-form button[type="submit"]').click();
    await expect(page.locator('.booking-lookup-card')).toHaveCount(0);
    await expect(page.locator('#booking-lookup-status')).toHaveText(
      '請填寫出生的日期。'
    );
  });

  test('自助改期占用新時段並釋出原時段', async ({ page }) => {
    await page.locator('[data-booking-type="initial"]').click();
    await page.locator('#patient-services [data-service]').first().click();
    await page.locator('[data-patient-slot]').first().click();
    await page.locator('#patient-name').fill('改期測試患者');
    await page.locator('#patient-phone').fill('0977000111');
    await fillBirthDate(page, { month: '04', day: '18' });
    await chooseNationality(page);
    await page.locator('#synthetic-confirmation').check();
    await submitBooking(page);

    await makeLatestBookingSelfCancellable(page);
    const before = await syntheticState(page);
    const originalSlotId = before.appointments.at(-1).slotId;

    await lookupBooking(page, {
      phone: '0977000111',
      birth: { month: '04', day: '18' }
    });
    // 只要第一個新時段；翻完四個月的每一天，在 WebKit 會超過 30 秒。
    await expandReschedule(page);
    const targetSlotId = await page
      .locator('[data-target-slot]')
      .first()
      .getAttribute('data-target-slot');
    expect(targetSlotId).toBeTruthy();
    await pickRescheduleSlot(page, targetSlotId!);
    await page.getByRole('button', { name: '確認改期' }).click();
    await expect(page.locator('#booking-lookup-status')).toContainText(
      '預約已改期'
    );

    const after = await syntheticState(page);
    const appointment = after.appointments.find(
      (item: { id: string }) => item.id === before.appointments.at(-1).id
    );
    expect(appointment.slotId).not.toBe(originalSlotId);
    expect(appointment.slotId).toBe(targetSlotId);
    expect(
      after.slots.find((item: { id: string }) => item.id === originalSlotId)
        .reservationId
    ).toBeUndefined();
    expect(
      after.slots.find((item: { id: string }) => item.id === appointment.slotId)
        .reservationId
    ).toBe(appointment.id);
  });

  test('逾當日 10:00 截止拒絕自助取消並提供電話與完整社群聯絡，拒絕不改狀態', async ({
    page
  }) => {
    await page.locator('[data-booking-type="initial"]').click();
    await page.locator('#patient-services [data-service]').first().click();
    await page.locator('[data-patient-slot]').first().click();
    await page.locator('#patient-name').fill('截止測試患者');
    await page.locator('#patient-phone').fill('0966111222');
    await fillBirthDate(page, { month: '12', day: '03' });
    await chooseNationality(page);
    await page.locator('#synthetic-confirmation').check();
    await submitBooking(page);

    await page.evaluate((key) => {
      const next = JSON.parse(localStorage.getItem(key) ?? 'null');
      // 昨日同時刻：當日 10:00 截止早已過去，且與 CI 執行時刻無關。
      next.appointments.at(-1).startsAt = new Date(
        Date.now() - 26 * 60 * 60_000
      ).toISOString();
      localStorage.setItem(key, JSON.stringify(next));
    }, STORAGE_KEY);
    await lookupBooking(page, {
      phone: '0966111222',
      birth: { month: '12', day: '03' }
    });
    await expect(page.locator('[data-managed-cancel]')).toHaveCount(0);
    await expect(page.locator('.booking-phone-fallback')).toHaveAttribute(
      'href',
      'tel:+886225771314'
    );
    await expect(page.locator('.booking-phone-fallback')).toHaveText(
      '立即撥打 02-2577-1314'
    );
    // 手機上整支號碼不折斷。
    const viewport = page.viewportSize()!;
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 700 });
      const rows = await page
        .locator('.booking-phone-fallback')
        .evaluate((link) => {
          const text = document.createTreeWalker(link, NodeFilter.SHOW_TEXT);
          while (text.nextNode()) {
            const start = text.currentNode.textContent!.indexOf('02-');
            if (start < 0) continue;
            const range = document.createRange();
            range.setStart(text.currentNode, start);
            range.setEnd(text.currentNode, start + '02-2577-1314'.length);
            return new Set(
              [...range.getClientRects()].map((rect) => Math.round(rect.top))
            ).size;
          }
          return 0;
        });
      expect(rows).toBe(1);
    }
    await page.setViewportSize(viewport);
    await expect(page.getByRole('link', { name: 'LINE' })).toHaveAttribute(
      'href',
      'https://page.line.me/821tzbtx'
    );
    await expect(page.getByRole('link', { name: 'Instagram' })).toHaveAttribute(
      'href',
      'https://www.instagram.com/beauessence.tw'
    );
    await expect(page.getByRole('link', { name: 'Messenger' })).toHaveAttribute(
      'href',
      'https://m.me/575723225620285'
    );
    await expect(page.getByRole('link', { name: 'Facebook' })).toHaveAttribute(
      'href',
      'https://www.facebook.com/beauessencetaipei/'
    );
    await expect(page.locator('.booking-contact-disclaimer')).toHaveText(
      '傳訊息不會自動取消預約。'
    );

    const denial = await page.evaluate(async (key) => {
      const storeUrl = performance
        .getEntriesByType('resource')
        .map((entry) => entry.name)
        .find((name) => /\/store\.[a-f0-9]+\.js$/.test(name));
      if (storeUrl === undefined) throw new Error('找不到 synthetic store。');
      const { stagingRequest } = await import(storeUrl);
      const before = localStorage.getItem(key);
      const state = await stagingRequest('/state');
      let message = '';
      try {
        await stagingRequest(
          `/patient/bookings/${state.appointments.at(-1).id}/self-cancel`,
          {
            method: 'POST',
            body: JSON.stringify({
              phone: '0966111222',
              birthDate: '--12-03'
            })
          }
        );
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      return {
        message,
        unchanged: before === localStorage.getItem(key)
      };
    }, STORAGE_KEY);
    expect(denial.message).toContain('請來電');
    expect(denial.unchanged).toBe(true);
  });

  // P12（業主 2026-07-27）：系統不寄簡訊、不寄信、不推播，完成畫面不能暗示有提醒。
  // COMPLETE-PAGE-2026-12-26 加回一句：提醒來自客人自己加的 Google 日曆。取消路徑改寫
  // 同一批 id，要確認跟著按鈕一起收掉。
  test('提醒那句只說是加入 Google 日曆才有，直接取消後和按鈕一起收掉', async ({
    page
  }) => {
    await page.locator('[data-booking-type="initial"]').click();
    await page.locator('#patient-services [data-service]').first().click();
    await page.locator('[data-patient-slot]').first().click();
    await page.locator('#patient-name').fill('測試患者丙');
    await page.locator('#patient-phone').fill('0933444555');
    await fillBirthDate(page, { month: '03', day: '09' });
    await chooseNationality(page);
    await page.locator('#synthetic-confirmation').check();
    await submitBooking(page);

    await expect(page.locator('#booking-complete-reminder')).toHaveText(
      '加入 Google 日曆，當天就會有提醒'
    );
    await expect(page.locator('[data-booking-result]')).not.toContainText(
      /提醒您到診|(診所|系統|我們)[^。]*提醒/
    );

    await makeLatestBookingSelfCancellable(page);
    await lookupBooking(page, {
      phone: '0933444555',
      birth: { month: '03', day: '09' }
    });
    await page.locator('[data-managed-cancel]').click();
    await page.locator('.confirm-dialog button.button-danger').click();

    await expect(page.locator('#booking-complete-heading')).toHaveText(
      '預約已取消'
    );
    // 取消後不能留著打勾：換成圈叉。
    await expect(page.locator('#booking-complete-mark circle')).toHaveCount(1);
    await expect(page.locator('#booking-result')).toContainText('已取消');
    await expect(page.locator('#booking-result')).not.toContainText('預約末碼');
    await expect(page.locator('#booking-complete-reminder')).toBeHidden();
    await expect(page.locator('#add-to-google-calendar')).toBeHidden();
    expect(
      await page.locator('#add-to-google-calendar').getAttribute('href')
    ).toBeNull();
  });

  // P1b：回診狀態自 2026-07-27 起顯示在按鈕**外**。留在按鈕裡的話，這段會變的
  // 文字會成為按鈕可及名稱的一部分，等於每次狀態更新都在改「這顆按鈕叫什麼」。
  test('回診狀態顯示在掛號別按鈕之外', async ({ page }) => {
    const status = page.locator('#follow-up-choice-status');
    await expect(status).toBeVisible();
    await expect(status).toContainText('回診狀態');
    expect(
      await status.evaluate(
        (element) => element.closest('[data-booking-type]') !== null
      ),
      '#follow-up-choice-status 又被放回掛號別按鈕裡了'
    ).toBe(false);
    // 但按鈕仍必須指得到它，否則報讀器聽不到「為什麼現在不能選回診」。
    await expect(
      page.locator('[data-booking-type="follow_up"]')
    ).toHaveAttribute('aria-describedby', 'follow-up-choice-status');
  });

  test('未勾選本機保存確認時擋下送出並說明原因', async ({ page }) => {
    await page.locator('[data-booking-type="initial"]').click();
    await page.locator('#patient-services [data-service]').first().click();
    await page.locator('[data-patient-slot]').first().click();
    await page.locator('#patient-name').fill('測試患者乙');
    await page.locator('#patient-phone').fill('0922333444');
    await fillBirthDate(page, { month: '11', day: '02' });
    await chooseNationality(page);
    // 告知草稿已讀要先勾起來，才驗得到「本機保存確認」這一條——兩個確認各自
    // 報錯，而已讀 gate 排在前面。只留一個沒勾，才知道報的是不是對的那一句。
    // 故意不勾 synthetic-confirmation。
    await page.locator('#confirm-patient-booking').click();

    await expect(page.locator('#synthetic-confirmation-error')).toBeVisible();
    // 沒有送出成功，完成結果維持隱藏。
    await expect(page.locator('[data-booking-result]')).toBeHidden();
  });

  // P7（業主 2026-07-27）：患者自述的備註與需求標籤。訊息來源與介紹人自
  // 2026-09-22 起不再收集（BOOKING-MINIMIZATION-2026-09-22）。
  test('備註與需求標籤會跟著預約一起存下來，來源與介紹人不再出現', async ({
    page
  }) => {
    await page.locator('[data-booking-type="initial"]').click();
    await page.locator('#patient-services [data-service]').first().click();
    await page.locator('[data-patient-slot]').first().click();
    await page.locator('#patient-name').fill('測試患者丁');
    await page.locator('#patient-phone').fill('0955666777');
    await fillBirthDate(page, { month: '08', day: '14' });
    await chooseNationality(page);

    await page.locator('[data-request-tag="same_day_procedure"]').check();
    await expect(page.locator('[data-source-tag]')).toHaveCount(0);
    await expect(page.locator('#patient-referrer')).toHaveCount(0);
    await page.locator('#patient-note').fill('曾經做過鼻中膈手術。');

    await page.locator('#synthetic-confirmation').check();
    await submitBooking(page);

    const state = await syntheticState(page);
    const appointment = state.appointments.at(-1);
    expect(appointment.requestTags).toEqual(['same_day_procedure']);
    expect(appointment).not.toHaveProperty('sourceTags');
    expect(appointment).not.toHaveProperty('referrerName');
    // 患者自述與櫃台的營運備註是**兩個欄位**：合成一個的話，櫃台一按「修改備註」
    // 就會把患者寫的話覆蓋掉，而且沒有任何痕跡。
    expect(appointment.patientNote).toBe('曾經做過鼻中膈手術。');
    expect(appointment.noteText).toBe('');
  });
});

// BOOKING-MINIMIZATION-2026-09-22：生日只收月日，國籍只分本國／外國，
// 不收身分證或護照。
test.describe('身分欄位', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/booking');
    await page.locator('[data-booking-type="initial"]').click();
    await page.locator('#patient-services [data-service]').first().click();
    await page.locator('[data-patient-slot]').first().click();
  });

  test('生日只收月日，存下來的是省略年份的形式', async ({ page }) => {
    await page.locator('#patient-name').fill('無年份');
    await page.locator('#patient-phone').fill('0911222333');
    await fillBirthDate(page, { month: '5', day: '20' });
    await chooseNationality(page);
    await page.locator('#synthetic-confirmation').check();
    await submitBooking(page);

    const state = await syntheticState(page);
    // `--MM-DD` 是 XSD gMonthDay：一眼看得出年份是刻意沒有的，而不是被截斷。
    // 個位數的月與日由介面補零，不是丟給 domain 處理。
    expect(state.patients.at(-1).birthDate).toBe('--05-20');
    await expect(page.locator('#patient-birth-year')).toHaveCount(0);
  });

  test('選外國時國籍記在預約上，表單沒有任何證件欄', async ({ page }) => {
    await expect(page.locator('#patient-national-id')).toHaveCount(0);
    await expect(page.locator('#patient-passport')).toHaveCount(0);
    await expect(page.locator('#patient-nhi-card')).toHaveCount(0);
    await expect(
      page.locator('[data-request-tag="foreign_national"]')
    ).toHaveCount(0);

    await page.locator('#patient-name').fill('外國籍患者');
    await page.locator('#patient-phone').fill('0922111000');
    await fillBirthDate(page, { month: '11', day: '02' });
    await chooseNationality(page, 'foreign');
    await page.locator('#synthetic-confirmation').check();
    await submitBooking(page);

    const state = await syntheticState(page);
    expect(state.patients.at(-1).nationality).toBe('foreign');
    expect(state.appointments.at(-1).intakeNationality).toBe('foreign');
    for (const removed of ['nationalId', 'passportNumber', 'hasNhiCard'])
      expect(state.patients.at(-1)).not.toHaveProperty(removed);
  });

  // PHONE-FORMAT-2026-12-14
  test('本國只收 09 開頭的手機；外國照原規則並提示填國碼', async ({ page }) => {
    await page.locator('#patient-name').fill('電話測試');
    const phone = page.locator('#patient-phone');
    const error = page.locator('#patient-phone-error');
    const hint = page.locator('#patient-phone-hint');
    await phone.fill('02-2577-0000');
    await fillBirthDate(page, { month: '6', day: '9' });
    await expect(error).toBeHidden();
    // 填之前就寫出要哪種號碼；出現紅字後不重複同一句。
    await expect(hint).toHaveText('09 開頭的手機');

    await chooseNationality(page);
    await expect(error).toHaveText('請填 09 開頭的 10 碼手機。');
    await expect(hint).toBeEmpty();
    await page.locator('#synthetic-confirmation').check();
    await page.locator('#confirm-patient-booking').click();
    await expect(phone).toBeFocused();

    await chooseNationality(page, 'foreign');
    await expect(error).toBeHidden();
    await expect(hint).toHaveText(
      '請填含國碼、聯絡得到的電話，例如 +1 202 555 0123。'
    );

    await chooseNationality(page);
    await expect(hint).toBeEmpty();
    await phone.fill('0912 000-905');
    await submitBooking(page);
  });

  // 盲測：國籍還沒選就填市話送出，只有電話沒提示，選了本國才第一次變紅。
  test('國籍還沒選就填市話送出：電話欄同時說明兩種寫法，紅字紅框', async ({
    page
  }) => {
    await page.locator('#patient-name').fill('市話測試');
    const phone = page.locator('#patient-phone');
    const error = page.locator('#patient-phone-error');
    await phone.fill('02-2577-0000');
    await fillBirthDate(page, { month: '6', day: '9' });
    // 還沒走到國籍那一題：填電話的當下不先標紅。
    await expect(error).toBeHidden();
    await page.locator('#synthetic-confirmation').check();
    await page.locator('#confirm-patient-booking').click();
    await expect(error).toHaveText(
      '請填 09 開頭的手機；外國電話請先選「外國」。'
    );
    // 有紅字時灰色提示讓開，不重複講一次（盲測 12/18：送出後兩個同時出現）。
    await expect(page.locator('#patient-phone-hint')).toHaveText('');
    await expect(phone).toHaveAttribute('aria-invalid', 'true');
    await expect(page.locator('#patient-nationality-error')).toBeVisible();
    // 錯誤的字與框和必填星號同一個紅色，不是灰色的說明。
    const readColors = () =>
      page.evaluate(() => {
        const color = (
          node: Element | null,
          key: 'color' | 'borderTopColor'
        ) => (node === null ? '' : getComputedStyle(node)[key]);
        return {
          danger: color(document.querySelector('.required-mark'), 'color'),
          error: color(document.getElementById('patient-phone-error'), 'color'),
          border: color(
            document.getElementById('patient-phone'),
            'borderTopColor'
          ),
          hint: color(document.getElementById('patient-phone-hint'), 'color')
        };
      });
    await expect
      .poll(async () => {
        const colors = await readColors();
        return {
          error: colors.error === colors.danger,
          border: colors.border === colors.danger,
          hint: colors.hint === colors.danger
        };
      })
      .toEqual({ error: true, border: true, hint: false });

    await chooseNationality(page, 'foreign');
    await expect(error).toBeHidden();
    await expect(page.locator('#patient-phone-hint')).toHaveText(
      '請填含國碼、聯絡得到的電話，例如 +1 202 555 0123。'
    );
  });

  // 審查 12/18：電話的提醒是後補的，送出時焦點跳過已經紅了的電話，落到下面的生日。
  // Q1（2026-12-25）：國籍移到電話前面，沒選國籍時焦點先到國籍；選了就到電話。
  test('國籍沒選、電話填市話、生日沒填就送出：焦點落在最上面有錯的那一題', async ({
    page
  }) => {
    await page.locator('#patient-name').fill('焦點測試');
    await page.locator('#patient-phone').fill('02-2577-0000');
    await page.locator('#synthetic-confirmation').check();
    await page.locator('#confirm-patient-booking').click();
    await expect(page.locator('#patient-nationality-error')).toBeVisible();
    await expect(page.locator('#patient-phone-error')).toBeVisible();
    await expect(page.locator('#patient-birth-error')).toBeVisible();
    await expect(page.locator('#patient-nationality-domestic')).toBeFocused();
    await chooseNationality(page);
    await page.locator('#confirm-patient-booking').click();
    await expect(page.locator('#patient-phone')).toBeFocused();
    // 拿到焦點的錯誤欄顯示一般的焦點框（3px、焦點色），和旁邊沒焦點的錯誤紅框分得開；
    // 單選鈕外面不加方框（盲測 12/18）。
    const look = () =>
      page.evaluate(() => {
        const style = (id: string) =>
          getComputedStyle(document.getElementById(id)!);
        const danger = getComputedStyle(
          document.querySelector('.required-mark')!
        ).color;
        return {
          focusWidth: style('patient-phone').outlineWidth,
          focusIsRed: style('patient-phone').outlineColor === danger,
          nearbyIsRed: style('patient-birth-month').outlineColor === danger,
          radioOutline: style('patient-nationality-domestic').outlineStyle
        };
      });
    await expect.poll(look).toEqual({
      focusWidth: '3px',
      focusIsRed: false,
      nearbyIsRed: true,
      radioOutline: 'none'
    });
  });

  test('沒選國籍時擋下送出並指出欄位', async ({ page }) => {
    await page.locator('#patient-name').fill('缺國籍');
    await page.locator('#patient-phone').fill('0933000111');
    await fillBirthDate(page, { month: '05', day: '20' });
    await page.locator('#synthetic-confirmation').check();
    await page.locator('#confirm-patient-booking').click();

    const error = page.locator('#patient-nationality-error');
    await expect(error).toBeVisible();
    await expect(error).toContainText('本國或外國');
    await expect(page.locator('[data-booking-result]')).toBeHidden();
  });
});

// P2（業主 2026-07-27）：醫師已登錄回診指示後，這位患者這一次要走的是回診，
// 初診鍵停用並說明原因。走的是真的路徑——患者自己約一次、櫃台標到診並登錄回診
// ——而不是捏造一筆 followUps 進去，否則測到的只是自己寫的假資料形狀。
test.describe('已確認回診時的掛號別', () => {
  test('初診鍵停用，並在按鈕外說明為什麼', async ({ page }) => {
    await page.goto('/booking');

    await page.locator('[data-booking-type="initial"]').click();
    await page.locator('#patient-services [data-service]').first().click();
    await page.locator('[data-patient-slot]').first().click();
    await page.locator('#patient-name').fill('回診測試');
    await page.locator('#patient-phone').fill('0977888999');
    await fillBirthDate(page, { month: '06', day: '11' });
    await chooseNationality(page);
    await page.locator('#synthetic-confirmation').check();
    await submitBooking(page);

    // 櫃台端：標成到診，再登錄「需要回診」。用的是工作臺實際會走的兩條路徑，
    // 權限也照常檢查——所以必須先登入（保留剛才那筆合成狀態）。
    await login(page, 'admin', { fresh: false });
    // 到診只能在預約當天記（VISIT-TRANSITION-TIMING-2026-12-02）：到診與完成看診時
    // 先把時鐘撥到這筆的開始之後，登錄回診前撥回現在。時鐘裝上後 performance
    // 是假的，所以先找好打包後的 store 網址。
    const { storeUrl, startsAt } = await page.evaluate((key) => {
      const url = performance
        .getEntriesByType('resource')
        .map((entry) => entry.name)
        .find((name) => /\/store\.[a-f0-9]+\.js$/.test(name));
      if (url === undefined)
        throw new Error('找不到打包後的 synthetic store module。');
      const saved = JSON.parse(window.localStorage.getItem(key) ?? 'null');
      return {
        storeUrl: url,
        startsAt: saved.appointments.at(-1).startsAt as string
      };
    }, STORAGE_KEY);
    await page.clock.setSystemTime(Date.parse(startsAt) + 60_000);
    await page.evaluate(async (url) => {
      const { stagingRequest } = await import(url);
      const state = await stagingRequest('/state');
      const appointment = state.appointments.at(-1);
      await stagingRequest(`/bookings/${appointment.id}/arrive`, {
        method: 'POST',
        body: '{}'
      });
      await stagingRequest(`/bookings/${appointment.id}/complete`, {
        method: 'POST',
        body: '{}'
      });
    }, storeUrl);
    await page.clock.setSystemTime(Date.now());
    const recorded = await page.evaluate(async (url) => {
      const { stagingRequest } = await import(url);
      const state = await stagingRequest('/state');
      const appointment = state.appointments.at(-1);
      // 回診網格只開每小時 :15 與 :45，所以目標時間直接取一個真的空回診時段，
      // 而不是自己湊一個時間字串。
      const slot = state.slots.find(
        (item) => item.kind === 'follow_up' && item.reservationId === undefined
      );
      const taipei = new Date(
        new Date(slot.startsAt).getTime() + 8 * 60 * 60 * 1000
      ).toISOString();
      await stagingRequest(`/follow-ups/${appointment.id}`, {
        method: 'POST',
        body: JSON.stringify({
          status: 'required',
          dueDate: taipei.slice(0, 10),
          dueTime: taipei.slice(11, 16)
        })
      });
      return taipei.slice(0, 10);
    }, storeUrl);
    expect(recorded).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    await page.goto('/booking');
    await expect(page.locator('[data-booking-type="follow_up"]')).toBeEnabled();
    await expect(page.locator('[data-booking-type="initial"]')).toBeDisabled();
    // 停用的按鈕不會自己說明原因，說明在兩顆按鈕共用的那一行上，而兩顆都以
    // aria-describedby 指向它。
    await expect(page.locator('#follow-up-choice-status')).toContainText(
      '初診暫不開放'
    );
    // 停用之後選取狀態也要跟著換掉，否則畫面停在一個按不到的選擇上。
    await expect(
      page.locator('[data-booking-type="follow_up"]')
    ).toHaveAttribute('aria-pressed', 'true');

    // F-W12-15：本機回診沒有身分確認，電話與生日是患者自己打的；
    // 中途查詢預約不得替他清掉（只清回診確認帶入的值）。
    await page.locator('#patient-services [data-service]').first().click();
    await page.locator('[data-patient-slot]').first().click();
    await page.locator('#patient-phone').fill('0977888999');
    await page.locator('#booking-management-open').click();
    await page.locator('#booking-lookup-phone').fill('0977000444');
    await page.locator('#booking-lookup-birth-month').fill('02');
    await page.locator('#booking-lookup-birth-day').fill('20');
    await page.locator('#booking-lookup-form button[type="submit"]').click();
    await expect(page.locator('#booking-lookup-status')).toBeVisible();
    await page.locator('#booking-management-close').click();
    await expect(page.locator('#patient-phone')).toHaveValue('0977888999');
  });
});

test.describe('Booking Page stays accountless', () => {
  test('does not overlay Google login when staff client-config is present', async ({
    page
  }) => {
    await page.route('**/v1/calendar-session/client-config', async (route) => {
      await route.fulfill({
        json: {
          apiKey: 'test-api-key',
          authDomain: 'example.invalid',
          projectId: 'test-project',
          appId: 'test-app-id'
        }
      });
    });
    await page.goto('/booking');
    await expect(page.locator('#patient-title')).toBeVisible();
    await expect(
      page.getByRole('button', { name: '用 Google 帳號登入' })
    ).toHaveCount(0);
    await expect(page.locator('.calendar-pilot-root')).toHaveCount(0);
    await expect(
      page.getByRole('heading', { name: '日曆審核登入' })
    ).toHaveCount(0);
  });
});

// web-patient-5：手機的返回鍵。
test.describe('瀏覽器的返回', () => {
  const step = (page: import('@playwright/test').Page, value: number) =>
    page.locator(`[data-booking-step="${value}"]`);
  // 先有上一頁，才看得出「離開預約頁」。
  test.beforeEach(async ({ page }) => {
    await page.goto('/privacy');
    await page.goto('/booking');
    await expect(page.locator('#patient-status')).toContainText('已載入');
    // 返回鍵的處理在載入完成後才接上：第一格標好就是接上了。
    await expect
      .poll(() => page.evaluate(() => history.state?.bookingDepth))
      .toBe(1);
  });
  async function toStepThree(page: import('@playwright/test').Page) {
    await page.locator('[data-booking-type="initial"]').click();
    await page.locator('#patient-services [data-service]').first().click();
    await page.locator('[data-patient-slot]').first().click();
    await expect(step(page, 3)).toBeVisible();
  }

  test('第三步返回到選時段，再返回到第一步；往前回來，填的資料還在', async ({
    page
  }) => {
    await toStepThree(page);
    await page.locator('#patient-name').fill('合成返回');
    await page.goBack();
    await expect(step(page, 2)).toBeVisible();
    await expect(
      page.locator('[data-patient-slot][aria-pressed="true"]')
    ).toBeVisible();
    await page.goBack();
    await expect(step(page, 1)).toBeVisible();
    await page.goForward();
    await expect(step(page, 2)).toBeVisible();
    await page.goForward();
    await expect(step(page, 3)).toBeVisible();
    await expect(page.locator('#patient-name')).toHaveValue('合成返回');

    // 畫面上的「上一步」和返回鍵走同一條路，不會愈按愈多格。
    await page.locator('[data-booking-back="2"]').click();
    await expect(step(page, 2)).toBeVisible();
    await page.goBack();
    await expect(step(page, 1)).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(/privacy/);
  });

  test('完成頁返回就離開，往前回來也不是已送出的表單', async ({ page }) => {
    await createPatientInitialBooking(page, {
      name: '合成完成返回',
      phone: '0977000444',
      birth: { month: '04', day: '18' }
    });
    await expect(page.locator('#booking-result')).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(/privacy/);
    await page.goForward();
    await expect(page.locator('#patient-status')).toContainText('已載入');
    await expect(step(page, 1)).toBeVisible();
    await expect(step(page, 3)).toBeHidden();
  });

  test('新分頁直接開預約頁：約好後按返回留在完成頁，不會跑回表單', async ({
    page,
    context
  }) => {
    const fresh = await context.newPage();
    const url = new URL('/booking', page.url()).href;
    await fresh.evaluate((target) => location.replace(target), url);
    await expect(fresh.locator('#patient-status')).toContainText('已載入');
    await createPatientInitialBooking(fresh, {
      name: '合成新分頁',
      phone: '0977000555',
      birth: { month: '04', day: '18' }
    });
    await fresh.evaluate(() => history.back());
    // 前面沒有頁可以離開：停在第一格，下一次返回就交給瀏覽器。
    await expect
      .poll(() => fresh.evaluate(() => history.state?.bookingDepth))
      .toBe(1);
    await expect(fresh.locator('#booking-result')).toBeVisible();
    await expect(step(fresh, 3)).toBeHidden();
  });

  test('上一頁回應很慢，完成頁返回也只退一頁', async ({ page }) => {
    await page.goto('/admin');
    await page.goto('/privacy');
    await page.goto('/booking');
    await createPatientInitialBooking(page, {
      name: '合成慢速返回',
      phone: '0977000666',
      birth: { month: '04', day: '18' }
    });
    await page.route('**/privacy', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await route.continue();
    });
    await page.evaluate(() => history.back());
    await page.waitForURL((url) => !url.pathname.startsWith('/booking'));
    await expect(page).toHaveURL(/privacy/);
  });

  test('沒裝 Google 日曆 App 的提醒出現後，完成頁返回一次就離開', async ({
    page
  }) => {
    await createPatientInitialBooking(page, {
      name: '合成日曆提醒',
      phone: '0977000777',
      birth: { month: '04', day: '18' }
    });
    await expect(page.locator('#booking-result')).toBeVisible();
    // Android 的 Chrome 開不了日曆 App 時會把網址加上這個標記。
    await page.evaluate(() => {
      location.hash = 'calendar-app-missing';
    });
    await expect(page).toHaveURL(/booking$/);
    await page.goBack();
    await expect(page).toHaveURL(/privacy/);
  });

  test('對話框開著時返回只關對話框，留在原本那一步', async ({ page }) => {
    const lookup = page.locator('#booking-management-dialog');
    await page.locator('#booking-management-open').click();
    await expect(lookup).toBeVisible();
    await page.goBack();
    await expect(lookup).toBeHidden();
    await expect(page).toHaveURL(/booking/);
    await expect(step(page, 1)).toBeVisible();
    // 用畫面上的關閉鈕也不會留下多的一格。
    await page.locator('#booking-management-open').click();
    await page.locator('#booking-management-close').click();
    await expect(lookup).toBeHidden();

    await toStepThree(page);
    await page.locator('#patient-name').fill('合成返回');
    await page.locator('#booking-restart').click();
    const confirm = page.locator('.confirm-dialog');
    await expect(confirm).toBeVisible();
    await page.goBack();
    await expect(confirm).toBeHidden();
    // 關掉等於取消：資料沒有清掉。
    await expect(step(page, 3)).toBeVisible();
    await expect(page.locator('#patient-name')).toHaveValue('合成返回');
    // 確認重新開始：一次退回第一步，再返回就離開。
    await page.locator('#booking-restart').click();
    await confirm.getByRole('button', { name: '清除並重新開始' }).click();
    await expect(step(page, 1)).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(/privacy/);
  });

  test('第三步重新整理後還在第三步，返回照樣一步一步退', async ({ page }) => {
    await toStepThree(page);
    // 這個值重新整理後會留著，先改掉，才看得出返回鍵的處理又接上了。
    await page.evaluate(() => {
      history.scrollRestoration = 'auto';
    });
    await page.reload();
    await expect(step(page, 3)).toBeVisible();
    await expect(page.locator('#patient-status')).toContainText('已帶回');
    await page.waitForFunction(() => history.scrollRestoration === 'manual');
    await page.goBack();
    await expect(step(page, 2)).toBeVisible();
    await page.goBack();
    await expect(step(page, 1)).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(/privacy/);
  });

  test('用過「跳至預約內容」之後，返回仍然不會跳出流程', async ({ page }) => {
    await toStepThree(page);
    await page.locator('.skip-link').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#patient-main')).toBeFocused();
    await expect(step(page, 3)).toBeVisible();
    await page.goBack();
    await expect(step(page, 2)).toBeVisible();
  });
});

// ---- 暫時量測：只印數字，不進最後的 PR ----
const PROBE_say = (what: string, data: unknown) => console.log(`PROBE|${what}|${JSON.stringify(data)}`);
/** 超出 `scope` 內容寬度的元素：標籤、寬度、右緣、自己的關鍵樣式。 */
const PROBE_over = (selector: string) => {
  const scope = document.querySelector(selector) ?? document.documentElement;
  const box = scope.getBoundingClientRect();
  const limit = Math.min(box.right, window.innerWidth);
  const seen = [...scope.querySelectorAll<HTMLElement>('*')].filter((n) => {
    const r = n.getBoundingClientRect();
    return r.width > 0 && r.right > limit + 0.5 && n.checkVisibility();
  });
  const doc = document.documentElement;
  return {
    page: doc.scrollWidth - doc.clientWidth,
    scope: scope.scrollWidth - scope.clientWidth,
    over: seen.slice(0, 14).map((n) => {
      const r = n.getBoundingClientRect();
      const s = getComputedStyle(n);
      const old = n.style.width;
      n.style.width = 'min-content';
      const min = Math.round(n.getBoundingClientRect().width);
      n.style.width = old;
      return `${n.localName}${n.id ? '#' + n.id : ''}.${[...n.classList].join('.')} x${Math.round(r.left)} w${Math.round(r.width)} r${Math.round(r.right)} min${min} ${s.display}/${s.wordBreak}/${s.overflowWrap}/${s.whiteSpace}/${s.fontSize}「${n.textContent!.replace(/\s+/g, '').slice(0, 14)}」`;
    })
  };
};
/** 一種候選寫法：加上去、量、拿掉。 */
const PROBE_with = (args: { css: string; selector: string; measure: string }) => {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(args.css);
  const before = [...document.adoptedStyleSheets];
  document.adoptedStyleSheets = [...before, sheet];
  const scope = document.querySelector(args.selector) ?? document.documentElement;
  const doc = document.documentElement;
  const out = { page: doc.scrollWidth - doc.clientWidth, scope: scope.scrollWidth - scope.clientWidth };
  document.adoptedStyleSheets = before;
  return out;
};
test('PROBE 合成情形', async ({ page }) => {
  await page.setContent('<!doctype html><html lang="zh-Hant-TW"><body></body></html>');
  PROBE_say('engine', await page.evaluate(() => ({
    ua: navigator.userAgent,
    hyphensNone: CSS.supports('-webkit-hyphens', 'none'),
    hyphensPlain: CSS.supports('hyphens', 'none'),
    balance: CSS.supports('text-wrap', 'balance'),
    pretty: CSS.supports('text-wrap', 'pretty'),
    autoPhrase: CSS.supports('word-break', 'auto-phrase'),
    touchCallout: CSS.supports('-webkit-touch-callout', 'none')
  })));
  const rows = await page.evaluate(() => {
    const out: string[] = [];
    const host = document.createElement('div');
    document.body.prepend(host);
    const S = '加入 Google 日曆，當天就會有提醒';
    const texts: Record<string, string> = {
      plain: S, wbr: '加入 Google 日曆，<wbr>當天就會有提醒',
      nowrap: '加入 Google 日曆，<span style="white-space:nowrap">當天就會有提醒</span>',
      noPunct: '加入日曆當天就會有提醒', allday: '這一格是整天的，或會重複', num: '共 1,234 筆（已約）請看過'
    };
    const boxes: Record<string, string> = {
      grid: 'display:grid', gridCenter: 'display:grid;justify-items:center', grid0: 'display:grid;grid-template-columns:minmax(0,1fr)',
      col: 'display:flex;flex-direction:column;align-items:center', row: 'display:flex', block: 'display:block'
    };
    for (const [t, html] of Object.entries(texts))
      for (const wb of ['normal', 'keep-all'])
        for (const ow of ['normal', 'break-word', 'anywhere'])
          for (const tw of ['wrap', 'balance']) {
            const cells: string[] = [];
            for (const [b, css] of Object.entries(boxes)) {
              host.innerHTML = `<div style="${css};width:200px;font:32px/1.5 sans-serif;margin:0"><p style="margin:0;word-break:${wb};overflow-wrap:${ow};text-wrap:${tw}">${html}</p></div>`;
              const box = host.firstElementChild as HTMLElement, p = box.firstElementChild as HTMLElement;
              const w = Math.round(p.getBoundingClientRect().width);
              if (b === 'block') {
                p.style.width = 'min-content'; const min = Math.round(p.getBoundingClientRect().width);
                p.style.width = 'max-content'; const max = Math.round(p.getBoundingClientRect().width); p.style.width = '';
                const lines: string[] = []; let top = NaN;
                const walk = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
                while (walk.nextNode()) for (let i = 0; i < walk.currentNode.textContent!.length; i++) {
                  const r = document.createRange(); r.setStart(walk.currentNode, i); r.setEnd(walk.currentNode, i + 1);
                  const q = r.getBoundingClientRect(); if (q.width === 0) continue;
                  if (Math.abs(q.top - top) > 8 || Number.isNaN(top)) { lines.push(''); top = q.top; }
                  lines[lines.length - 1] += walk.currentNode.textContent![i];
                }
                cells.push(`min${min} max${max} ${lines.join('/')}`);
              }
              cells.push(`${b} w${w} s${box.scrollWidth - 200}`);
            }
            out.push(`${t} ${wb} ${ow} ${tw}: ${cells.join(' | ')}`);
          }
    host.remove();
    return out;
  });
  for (const row of rows) console.log(`PROBE|text|${row}`);
  const legends = await page.evaluate(() => {
    const out: string[] = [];
    const host = document.createElement('div');
    document.body.prepend(host);
    const kinds: Record<string, string> = {
      grid: 'display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px', gridAuto: 'display:grid;gap:8px',
      flex: 'display:flex;gap:8px', flexWrap: 'display:flex;flex-wrap:wrap;gap:8px', block: 'display:block', inlineFlex: 'display:inline-flex;gap:8px'
    };
    const legendCss: Record<string, string> = {
      none: '', gridRow: 'grid-column:1/-1', float: 'float:left;width:100%', full: 'width:100%', contents: 'display:contents',
      hiddenLike: 'position:absolute;clip-path:inset(50%);width:1px;height:1px;overflow:hidden', innerBlock: 'display:block', basis: 'flex:0 0 100%'
    };
    for (const [k, css] of Object.entries(kinds))
      for (const [l, lcss] of Object.entries(legendCss)) {
        host.innerHTML = `<fieldset style="${css};width:470px;margin:0;padding:0;border:0;min-width:0;font:16px/1.5 sans-serif"><legend style="padding:0;margin-bottom:4px;${lcss}">為什麼不能約？</legend>${['甲', '乙', '丙', '丁'].map((c) => `<label style="border:1px solid">${c}</label>`).join('')}</fieldset>`;
        const f = host.firstElementChild!.getBoundingClientRect();
        const at = (n: Element) => { const r = n.getBoundingClientRect(); return `${Math.round((r.left - f.left) * 10) / 10},${Math.round((r.top - f.top) * 10) / 10}+${Math.round(r.width * 10) / 10}`; };
        out.push(`${k} ${l}: h${Math.round(f.height)} legend ${at(host.querySelector('legend')!)} labels ${[...host.querySelectorAll('label')].map(at).join(' ')}`);
      }
    host.remove();
    return out;
  });
  for (const row of legends) console.log(`PROBE|legend|${row}`);
});
const PROBE_patient: Record<string, string> = {
  none: '',
  p_anywhere: '.booking-complete .actions p{overflow-wrap:anywhere}',
  p_max: '.booking-complete .actions p{max-width:100%}',
  p_min0: '.booking-complete .actions p{min-width:0;max-width:100%;overflow-wrap:anywhere}',
  p_normal: '.booking-complete .actions p{word-break:normal}',
  when_anywhere: '.booking-complete .when > span{white-space:normal;overflow-wrap:anywhere}',
  dates_min0: '.booking-lookup-reschedule > *, .patient-slot-dates, .patient-slot-dates > *{min-width:0}',
  dates_cols: '.patient-body .patient-slot-dates{grid-template-columns:repeat(auto-fill,minmax(min(9.5rem,100%),1fr))}',
  all: '.booking-complete .actions p{max-width:100%;overflow-wrap:anywhere}.booking-lookup-reschedule > *, .patient-slot-dates, .patient-slot-dates > *{min-width:0}'
};
for (const [width, height] of [[320, 568], [390, 664]] as const)
  test(`PROBE 客人頁 ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await openPatientRescheduleControls(page);
    await expandReschedule(page);
    await doubleText(page);
    const dialog = '#booking-management-dialog';
    PROBE_say(`查詢視窗 ${width}`, await page.evaluate(PROBE_over, dialog));
    PROBE_say(`查詢視窗內層 ${width}`, await page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>('#booking-management-dialog *')].filter((n) => n.scrollWidth > n.clientWidth + 1 && n.clientWidth > 0).slice(0, 12).map((n) => `${n.localName}.${[...n.classList].join('.')} ${n.scrollWidth}/${n.clientWidth} ${getComputedStyle(n).display} cols ${getComputedStyle(n).gridTemplateColumns}`)));
    for (const [name, css] of Object.entries(PROBE_patient))
      PROBE_say(`候選 查詢視窗 ${width} ${name}`, await page.evaluate(PROBE_with, { css, selector: dialog, measure: '' }));
    await page.locator('#booking-management-close').click();
    PROBE_say(`完成頁 ${width}`, await page.evaluate(PROBE_over, '.booking-complete'));
    for (const [name, css] of Object.entries(PROBE_patient))
      PROBE_say(`候選 完成頁 ${width} ${name}`, await page.evaluate(PROBE_with, { css, selector: '.booking-complete', measure: '' }));
    await page.screenshot({ path: `test-results/probe-complete-${width}.png`, fullPage: true });
  });
