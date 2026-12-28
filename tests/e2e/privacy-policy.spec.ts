import type { Locator, Page } from '@playwright/test';

import { expect, test } from './support/test';

import {
  fillLookup,
  openBooking,
  openSlots,
  toReturnForm
} from './support/online-booking';
import {
  chooseNationality,
  fillBirthDate,
  pickRescheduleSlot,
  rescheduleDone,
  submitBooking
} from './support/patient';
import { press } from './support/tap';
import { doubleText } from './support/text-size';
import { STORAGE_KEY } from './support/workbench';

// 個資法第 8 條要求「蒐集前告知」六項事項。這支測試把六項事項釘成頁面必須成立的
// 內容，而不是靠人記得——政策頁最常見的退步不是寫錯，是改版時整段被刪掉。
//
// 這裡驗的是「該說的有沒有說」「說的是不是真的」與「找不找得到」，不是法律用語是否
// 精確；第 4 版的文字由負責人 2026-12-28 看過同意（OWNER-ANSWERS-2026-12-28），
// 正式發布前還是草稿。

/** 第 8 條的六項，對到告知的哪一節。 */
const DUTIES = [
  ['s1', '一、誰在收您的資料'], // 機構名稱
  ['s2', '二、為什麼要收'], // 蒐集目的
  ['s3', '三、我們會存哪些資料'], // 個資類別
  ['s4', '四、存多久'], // 利用期間
  ['s5', '五、放在哪裡'], // 地區
  ['s6', '六、誰看得到'], // 對象及方式
  ['s7', '七、您可以要求什麼'], // 權利及行使方式
  ['s8', '八、不提供會怎樣'] // 不提供的影響
] as const;
/** 電話、日期、法定編號與空格各佔幾行：一個一塊，只能有一行。 */
const linesOfWholeParts = (root: Locator) =>
  root.locator('a[href^="tel:"], .whole').evaluateAll((parts) =>
    parts.map((part) => {
      const range = document.createRange();
      range.selectNodeContents(part);
      const tops = [...range.getClientRects()].map((r) => Math.round(r.top));
      return `${part.textContent?.trim() ?? ''}：${new Set(tops).size} 行`;
    })
  );
const expectWholePartsUnbroken = async (root: Locator) => {
  const parts = await linesOfWholeParts(root);
  expect(parts).toEqual(
    expect.arrayContaining([
      '02-2577-1314：1 行',
      '0800-000-913：1 行',
      '2026年12月28日：1 行',
      '（〇六四）、：1 行'
    ])
  );
  expect(parts.filter((part) => !part.endsWith('：1 行'))).toEqual([]);
};
const REST = [
  '九、您的瀏覽器裡會留什麼',
  '十、怎麼保護',
  '十一、這一頁改了會怎樣'
];
const section = (page: Page, id: string) =>
  page.locator(`section[aria-labelledby="${id}"]`);
/** 一節的字，換行與空格不算。 */
const words = async (page: Page, id: string) =>
  (await section(page, id).innerText()).replace(/\s+/g, '');

test.describe('隱私權政策頁', () => {
  test('/privacy 可直接開啟，/privacy.html 則 301 導向它', async ({
    page,
    request
  }) => {
    await page.goto('/privacy');
    await expect(
      page.getByRole('heading', { level: 1, name: /隱私權政策/ })
    ).toBeVisible();

    // 兩個網址並存會讓搜尋引擎看到重複內容，也讓分享出去的連結各不相同。
    const direct = await request.get('/privacy.html', {
      maxRedirects: 0
    });
    expect(direct.status()).toBe(301);
    expect(direct.headers()['location']).toBe('/privacy');
  });

  test('個資法第 8 條要求告知的六項事項都在頁面上', async ({ page }) => {
    await page.goto('/privacy');
    for (const [id, heading] of DUTIES)
      await expect(
        section(page, id).getByRole('heading', { name: heading, exact: true })
      ).toBeVisible();
    // 十一節一節不少，順序也照這樣。
    await expect(page.locator('section[aria-labelledby^="s"] > h2')).toHaveText(
      [...DUTIES.map(([, heading]) => heading), ...REST]
    );

    // 現在就打得通的兩支電話。登記全名與信箱還沒有，所以頁面一定還是草稿。
    const who = section(page, 's1');
    await expect(who.locator('a[href="tel:+886225771314"]')).toBeVisible();
    await expect(who.locator('a[href="tel:+886800000913"]')).toBeVisible();
    await expect(who).toContainText('一森渼診所');
    await expect(page.locator('.policy-meta')).toContainText('草稿，尚未生效');
  });

  test('存多久、放哪裡、誰看得到，說的是系統現在的做法', async ({ page }) => {
    await page.goto('/privacy');
    // 負責人 2026-10-30 的決定：滿兩年封存、不自動刪除；頁面不得再說「期滿後刪除」。
    const keep = await words(page, 's4');
    expect(keep).toContain('從最後一次預約的日期起2年');
    expect(keep).toContain('封存的不會自動刪除');
    expect(keep).toContain('誰做了什麼的紀錄：3年');
    expect(keep).not.toContain('期滿後刪除');
    expect(await words(page, 's5')).toContain('資料庫和備份放在臺灣');
    // ADR-0002（OWNER-BATCH-2026-09-29B）：專用預約日曆的事件標題含姓名、電話、出生月日、
    // 看診類型與項目、備註；頁面必須照實說，不能再說「不含您的姓名」。
    const audience = await words(page, 's6');
    expect(audience).toContain(
      '標題有姓名、電話、出生月日、初診或回診、看診項目，和您寫的備註'
    );
    expect(audience).toContain('只有診所授權的人看得到');
    expect(audience).not.toContain('不含您的姓名');
  });

  // 表單多問一格、告知沒有跟著寫，這裡會紅。
  test('預約表單問的每一格，告知都寫了', async ({ page }) => {
    await openBooking(page);
    const asked = await page
      .locator('#patient-booking-form :is(input, select, textarea)')
      .evaluateAll((fields) =>
        fields.map((field) => field.getAttribute('name') ?? field.id)
      );
    const told: Record<string, string> = {
      'patient-name': '姓名',
      'patient-nationality': '國籍（本國或外國）',
      'patient-phone': '電話',
      'patient-birth-month': '出生月日（不收年份）',
      'patient-birth-day': '出生月日（不收年份）',
      'patient-note': '想先告訴診所的話，選填，最多 120 字，請不要寫病情'
    };
    // 「我知道這是測試版」那一格不是客人的資料。
    expect(
      [...new Set(asked)].filter((name) => name !== 'synthetic-confirmation')
    ).toEqual(Object.keys(told));

    await page.goto('/privacy');
    const categories = section(page, 's3');
    for (const field of [
      ...Object.values(told),
      '哪天幾點、初診或回診、看診項目，還有改期、取消、到診、沒來',
      '我們不收身分證字號、居留證號、護照號碼、健保卡號、電子郵件和付款資料'
    ])
      await expect(categories).toContainText(field);
    // OWNER-ANSWERS-2026-12-27：線上預約不收需求標籤。
    await expect(page.locator('body')).not.toContainText('需求標籤');
  });

  // 目前資料根本沒有離開裝置。若政策頁講得像診所已經在蒐集，那是反向的不實陳述。
  test('說清楚現在是測試版本、資料不會傳到診所', async ({ page }) => {
    await page.goto('/privacy');
    const notice = page.locator('.policy-notice-strong');
    await expect(notice).toBeVisible();
    await expect(notice).toContainText('測試版本');
    await expect(notice).toContainText('不會傳送到診所');
    // PRIVACY-TEST-URL-WORDING-2026-12-23：內部測試路由（API 模式）的資料會送到
    // 測試伺服器，上面那句只對本機模式成立；業主核准的例外句必須一字不差地在場。
    await expect(notice).toContainText(
      '例外：用診所給的測試網址時，您在預約頁填寫的測試資料會送到診所的測試伺服器保存，不是只保存在您自己這台裝置的瀏覽器；只供測試，請勿填真實資料。'
    );
    // 草稿身分同樣要標示，避免被當成診所的正式聲明引用。
    await expect(page.locator('body')).toContainText('草稿');
  });

  // 個資法要的是「蒐集**前**告知」，所以連結必須在填完資料、按下送出之前就看得
  // 到——躺在頁尾不算。要驗這件事就得真的走到那一步：資料欄位在步驟 3，前面兩步
  // 沒走完它是隱藏的。
  test('填寫資料的那一步就看得到告知連結，且在送出鈕之前', async ({ page }) => {
    await page.goto('/booking');

    await page.locator('[data-booking-type="initial"]').click();
    await page.locator('#patient-services [data-service]').first().click();
    await expect(page.locator('[data-patient-slot]').first()).toBeVisible();
    await page.locator('[data-patient-slot]').first().click();

    const noticeLink = page.locator('#open-privacy-policy');
    await expect(noticeLink).toBeVisible();
    // 入口必須是真的連結：沒有 JavaScript 時它是唯一走得到完整告知的路。
    await expect(noticeLink).toHaveAttribute('href', '/privacy');

    // 順序也要對：告知在送出鈕之上，不是送出之後才補一句。
    const linkBox = await noticeLink.boundingBox();
    const submitBox = await page
      .locator('#confirm-patient-booking')
      .boundingBox();
    expect(linkBox).not.toBeNull();
    expect(submitBox).not.toBeNull();
    expect(linkBox!.y).toBeLessThan(submitBox!.y);
  });

  test('政策頁只有一條回預約的路，不帶任何已讀或同意狀態', async ({ page }) => {
    await page.goto('/privacy');
    const returnLink = page.locator('#policy-agree a');
    await expect(returnLink).toHaveCount(1);
    await expect(returnLink).toHaveAttribute('href', '/booking');
    await expect(page.locator('#policy-agree')).not.toContainText(/勾選|同意/);
    // web-patient-12：頂端的連結也不說有東西要確認。
    const jump = page.locator('.policy-jump');
    await expect(jump).toHaveText('直接到最下面，回到預約');
    await expect(jump).not.toContainText(/確認|勾選|同意/);

    await returnLink.click();
    await expect(page).toHaveURL(/\/booking$/);
    expect(
      await page.evaluate(() => JSON.stringify({ ...window.localStorage }))
    ).not.toMatch(/privacy-v\d|policyAcceptance|consent/i);
  });

  test('載入 v7 時清除所有舊版合成狀態與其政策版本殘留', async ({ page }) => {
    await page.goto('/booking');
    await page.evaluate(() => {
      window.localStorage.clear();
      for (let version = 1; version <= 6; version += 1) {
        window.localStorage.setItem(
          `beauessence_synthetic_online_preview_v${version}`,
          JSON.stringify({
            schemaVersion: version,
            policyVersion: 'privacy-v1',
            syntheticResidue: true
          })
        );
      }
    });

    await page.reload();
    await expect(page.locator('[data-booking-type="initial"]')).toBeVisible();
    const persisted = await page.evaluate(() =>
      Object.fromEntries(Object.entries(window.localStorage))
    );
    for (let version = 1; version <= 6; version += 1) {
      expect(persisted).not.toHaveProperty(
        `beauessence_synthetic_online_preview_v${version}`
      );
    }
    expect(JSON.stringify(persisted)).not.toMatch(
      /privacy-v\d|policyVersion|syntheticResidue/i
    );
  });

  // 個資法要的是「蒐集**前**告知」。
  //
  // 2026-07-27（P6，業主）：呈現由攤開的六項摘要改為一行勾選＋句中入口。**低調的
  // 是版面，不是內容**——六件事現在由那個入口一次展開全文，而不是再抄一份摘要在
  // 表單裡（法律文件抄兩份必然漂移）。所以這一組測試改成驗三件事：入口在送出鈕
  // 之上、勾選是獨立的一項、展開的是政策頁本人。
  test.describe('表單裡的告知入口', () => {
    async function reachDetailsStep(page: import('@playwright/test').Page) {
      await page.goto('/booking');
      await page.locator('[data-booking-type="initial"]').click();
      await page.locator('#patient-services [data-service]').first().click();
      await expect(page.locator('[data-patient-slot]').first()).toBeVisible();
      await page.locator('[data-patient-slot]').first().click();
    }

    test('告知是送出鈕上方的一行說明，不是要人勾選的同意', async ({ page }) => {
      await reachDetailsStep(page);
      const entry = page.locator('#open-privacy-policy');
      const line = page.locator('p:has(#open-privacy-policy)');
      await expect(line).toContainText('保存多久');
      await expect(line).toContainText('有哪些權利');
      await expect(line).not.toContainText(/同意|勾選/);
      // 表單裡只剩「測試版本」那一個確認，沒有告知的勾選框。
      await expect(
        page.locator('#patient-booking-form label:has(#open-privacy-policy)')
      ).toHaveCount(0);

      const lineBox = await entry.boundingBox();
      const submitBox = await page
        .locator('#confirm-patient-booking')
        .boundingBox();
      expect(lineBox!.y).toBeLessThan(submitBox!.y);
      // 就在按鈕正上方，不用往回找。
      expect(submitBox!.y - (lineBox!.y + lineBox!.height)).toBeLessThan(48);
    });

    // 摘要不再攤在表單上，所以那六件事**必須**在展開的全文裡找得到——否則這次
    // 改版就是把告知從「低調」變成「沒有」。
    test('六項事實仍然找得到，只是改由入口一次展開', async ({ page }) => {
      const moduleRequests: string[] = [];
      page.on('request', (request) => {
        if (request.url().includes('/policy-dialog-content'))
          moduleRequests.push(request.url());
      });
      await reachDetailsStep(page);
      expect(moduleRequests).toEqual([]);
      await page.locator('#open-privacy-policy').click();
      const body = page.locator('.policy-dialog-body');
      await expect(body).toBeVisible();
      expect(moduleRequests).toHaveLength(1);
      for (const [, heading] of DUTIES)
        await expect(body).toContainText(heading);
      // web-css-16：全文和這一頁的內文一樣大。
      const pageText = await page
        .locator('body')
        .evaluate((node) => parseFloat(getComputedStyle(node).fontSize));
      const sizes = await body
        .locator('p, li, dd')
        .evaluateAll((nodes) =>
          nodes.map((node) => parseFloat(getComputedStyle(node).fontSize))
        );
      expect(sizes.length).toBeGreaterThan(10);
      expect(Math.min(...sizes)).toBeGreaterThanOrEqual(pageText);
    });

    test('小手機的彈窗：電話、日期與編號不拆成兩行；字放大兩倍也不用左右捲', async ({
      page
    }) => {
      await page.setViewportSize({ width: 320, height: 640 });
      await reachDetailsStep(page);
      await page.locator('#open-privacy-policy').click();
      const body = page.locator('.policy-dialog-body');
      await expect(body).toContainText(REST.at(-1)!);
      await expectWholePartsUnbroken(body);
      await doubleText(page);
      expect(
        await body.evaluate((node) => node.scrollWidth - node.clientWidth)
      ).toBe(0);
    });

    test('告知模組載入失敗仍可讀全文，且不建立同意或預約', async ({ page }) => {
      let blockedImports = 0;
      await page.route('**/policy-dialog-content*.js', async (route) => {
        blockedImports += 1;
        await route.abort();
      });
      await reachDetailsStep(page);
      expect(blockedImports).toBe(0);
      const storedBefore = await page.evaluate(
        (key) => window.localStorage.getItem(key),
        STORAGE_KEY
      );

      await page.locator('#open-privacy-policy').click();
      await expect(page).toHaveURL(/\/privacy$/);
      await expect(
        page.getByRole('heading', { level: 1, name: /隱私權政策/ })
      ).toBeVisible();
      expect(blockedImports).toBeGreaterThan(0);
      expect(
        await page.evaluate(
          (key) => window.localStorage.getItem(key),
          STORAGE_KEY
        )
      ).toBe(storedBefore);
    });

    test('不必確認告知就能送出，而且不留下任何同意紀錄', async ({ page }) => {
      await reachDetailsStep(page);
      await page.locator('#patient-name').fill('告知測試');
      await page.locator('#patient-phone').fill('0912345678');
      await fillBirthDate(page, { month: '05', day: '20' });
      await chooseNationality(page);
      await page.locator('#synthetic-confirmation').check();
      await submitBooking(page);

      // 真的執行一次會寫入 localStorage 的預約後，資料裡仍不得憑空出現政策版本或
      // 接受證據。初始狀態本身也可能藏著舊欄位。
      const persistedState = await page.evaluate((key) => {
        const value = window.localStorage.getItem(key);
        return value === null ? null : JSON.parse(value);
      }, STORAGE_KEY);
      expect(persistedState).not.toBeNull();
      expect(persistedState).not.toHaveProperty('policyVersion');
      expect(JSON.stringify(persistedState)).not.toMatch(
        /privacy-v\d|policyAcceptance|consent/i
      );
    });

    test('全文就地展開，內容是政策頁本人而不是另一份抄本', async ({ page }) => {
      await reachDetailsStep(page);
      // 從未開啟前，對話框不得出現在畫面上（display 寫在基礎選擇器上會壞掉）。
      await expect(page.locator('.policy-dialog')).toBeHidden();

      await page.locator('#open-privacy-policy').click();
      const body = page.locator('.policy-dialog-body');
      await expect(body).toBeVisible();
      // 取自 /privacy 的實際段落，抄一份在預約頁裡不會有這些。
      await expect(body).toContainText('七、您可以要求什麼');
      await expect(body).toContainText('八、不提供會怎樣');
      // 彈窗自己有標題，內文的 h1 要拿掉避免重複報讀。
      await expect(body.locator('h1')).toHaveCount(0);

      // 關掉之後回到原本填到一半的表單，資料還在。
      await page.locator('.policy-dialog-actions button').click();
      await expect(page.locator('.policy-dialog')).toBeHidden();
      await expect(page.locator('#patient-name')).toBeVisible();
    });

    test('從 Step 3 讀完返回時保留選擇、表單、步驟與焦點', async ({ page }) => {
      await reachDetailsStep(page);
      const selectedSlot = page.locator(
        '[data-patient-slot][aria-pressed="true"]'
      );
      const selectedSlotId =
        await selectedSlot.getAttribute('data-patient-slot');

      await page.locator('#patient-name').fill('政策返回測試');
      await page.locator('#patient-phone').fill('0911222333');
      await fillBirthDate(page, { month: '08', day: '18' });
      await chooseNationality(page);
      await page.locator('#patient-note').fill('保留這段尚未送出的內容');

      const opener = page.locator('#open-privacy-policy');
      await opener.click();
      const dialog = page.locator('.policy-dialog');
      await expect(dialog).toBeVisible();
      await page
        .locator('.policy-dialog-body')
        .evaluate((element) => element.scrollTo(0, element.scrollHeight));
      await dialog.locator('a[href="/booking"]').click();

      await expect(dialog).toBeHidden();
      await expect(page).toHaveURL(/\/booking$/);
      await expect(page.locator('[data-booking-step="3"]')).toBeVisible();
      await expect(page.locator('[data-step-indicator="3"]')).toHaveAttribute(
        'aria-current',
        'step'
      );
      await expect(
        page.locator(`[data-patient-slot="${selectedSlotId}"]`)
      ).toHaveAttribute('aria-pressed', 'true');
      await expect(page.locator('#patient-name')).toHaveValue('政策返回測試');
      await expect(page.locator('#patient-phone')).toHaveValue('0911222333');
      await expect(page.locator('#patient-birth-month')).toHaveValue('08');
      await expect(page.locator('#patient-birth-day')).toHaveValue('18');
      await expect(page.locator('#patient-nationality-domestic')).toBeChecked();
      await expect(page.locator('#patient-note')).toHaveValue(
        '保留這段尚未送出的內容'
      );
      await expect(opener).toBeFocused();
    });

    test('取不到全文時給的是另一條看得到全文的路，不是一句抱歉', async ({
      page
    }) => {
      await reachDetailsStep(page);
      // 讓 /privacy 這一次請求失敗，模擬離線或部署缺檔。
      await page.route('**/privacy', (route) => route.abort());
      await page.locator('#open-privacy-policy').click();
      const fallback = page.locator('.policy-dialog-fallback');
      await expect(fallback).toBeVisible();
      await expect(fallback.locator('a')).toHaveAttribute('href', '/privacy');
    });
  });

  for (const width of [320, 390])
    test(`${width} 寬：電話、日期與編號不拆成兩行；字放大兩倍真的變大，也不用左右捲`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await page.goto('/privacy');
      const sideways = () =>
        page.evaluate(() => {
          const { scrollWidth, clientWidth } = document.documentElement;
          return scrollWidth - clientWidth;
        });
      const sizes = () =>
        page
          .locator('header :is(a, strong, small), main *, footer *')
          .evaluateAll((nodes) =>
            nodes.map((node) => parseFloat(getComputedStyle(node).fontSize))
          );
      expect(await sideways()).toBe(0);
      await expectWholePartsUnbroken(page.locator('main'));

      const before = await sizes();
      await doubleText(page);
      const after = await sizes();
      for (const [index, size] of after.entries())
        expect(size / before[index]!).toBeCloseTo(2, 2);
      expect(await sideways()).toBe(0);
    });

  test('本頁維持零指令碼與零字型下載', async ({ page }) => {
    const scripts: string[] = [];
    const fonts: string[] = [];
    page.on('request', (request) => {
      if (request.resourceType() === 'script') scripts.push(request.url());
      if (request.resourceType() === 'font') fonts.push(request.url());
    });
    await page.goto('/privacy');
    await expect(
      page.getByRole('heading', { level: 1, name: /隱私權政策/ })
    ).toBeVisible();
    expect(scripts).toEqual([]);
    expect(fonts).toEqual([]);
  });

  // 第九節說這個分頁只記三樣、姓名電話生日備註不留。照客人會走的路真的走一遍，
  // 每一步都看瀏覽器裡多了什麼。
  test.describe('瀏覽器裡留了什麼', () => {
    const NAME = '合成瀏覽器甲';
    const PHONE = '0912345678';
    const NOTE = '合成備註請勿保存';

    /**
     * 只准有告知寫的三樣和深淺色。每一樣都照格式逐欄看，放不進別的字；再把姓名、電話、
     * 備註、遮過的姓名直接找一次。
     */
    async function kept(page: Page) {
      const { tab, device, databases } = await page.evaluate(async () => ({
        tab: { ...window.sessionStorage },
        device: { ...window.localStorage },
        databases: (await indexedDB.databases()).map(({ name }) => name)
      }));
      expect(await page.context().cookies()).toEqual([]);
      expect(databases).toEqual([]);
      const { beauessence_theme: theme, ...onDevice } = device;
      expect(onDevice).toEqual({});
      const {
        bookingProgress: progress = '',
        bookingRetry: retry = '[]',
        itrs: pass,
        ...others
      } = tab;
      expect(others).toEqual({});
      expect(progress).toMatch(/^(?:service_\w+ slot_\w+ \d*)?$/);
      const sends = JSON.parse(retry) as Record<string, unknown>[];
      for (const { h, k, at, older, ...more } of sends) {
        expect(more).toEqual({});
        expect(h).toMatch(/^[0-9a-f]{64}$/);
        expect(k).toMatch(/^idem_[0-9a-f]{32}$/);
        expect(at).toEqual(expect.any(Number));
        expect([true, undefined]).toContain(older);
      }
      expect([undefined, 'return_session_synthetic']).toContain(pass);
      const all = JSON.stringify([tab, device]);
      for (const word of [NAME, PHONE, NOTE, '測○甲', '05-20', 'appointment_'])
        expect(all).not.toContain(word);
      return { progress, sends: sends.length, pass, theme };
    }

    test('約、沒等到結果再送、查詢、改期、取消，都不留姓名電話生日備註', async ({
      page
    }) => {
      await openBooking(page, {
        slots: openSlots('2027-01-13', 30),
        posts: [{ status: 503, code: 'SERVICE_UNAVAILABLE' }]
      });
      await page.route('**/v1/bookings/*/cancel', (route) =>
        route.fulfill({
          json: {
            appointmentId: 'appointment_synthetic_0042',
            status: 'cancelled'
          }
        })
      );
      const nothing = { progress: '', sends: 0, pass: undefined };
      expect(await kept(page)).toMatchObject(nothing);

      // 選到一半：記看診項目和時段。
      await press(page.locator('[data-booking-type="initial"]'));
      await press(page.locator('#patient-services [data-service]').first());
      await press(page.locator('[data-patient-slot]').first());
      await page.locator('#patient-name').fill(NAME);
      await chooseNationality(page);
      await page.locator('#patient-phone').fill(PHONE);
      await fillBirthDate(page, { month: '05', day: '20' });
      await page.locator('#patient-note').fill(NOTE);
      await page.locator('#synthetic-confirmation').check();
      expect((await kept(page)).progress).not.toBe('');

      // 送出去沒等到結果：多一個避免重複送出的編號。
      await press(page.locator('#confirm-patient-booking'));
      const retry = page
        .locator('#patient-submit-status')
        .getByRole('button', { name: '重試' });
      await expect(retry).toBeVisible();
      expect((await kept(page)).sends).toBe(1);

      // 約成了：兩樣都清掉。
      await press(retry);
      await expect(page.locator('#booking-result')).toContainText(
        '2027年1月13日'
      );
      expect(await kept(page)).toMatchObject(nothing);

      // 查詢：只多一張通行碼。
      await press(page.locator('#booking-management-open'));
      await press(page.locator('[data-lookup-again]'));
      await fillLookup(page, press);
      await expect(page.locator('.booking-lookup-card')).toBeVisible();
      expect((await kept(page)).pass).toBe('return_session_synthetic');

      await pickRescheduleSlot(page, 'last', press);
      await press(page.getByRole('button', { name: '確認改期' }));
      await rescheduleDone(page);
      await kept(page);

      await press(page.locator('[data-managed-cancel]'));
      await press(page.getByRole('button', { name: '確認取消' }));
      await expect(page.locator('#booking-lookup-status')).toContainText(
        '已取消'
      );
      await kept(page);
    });

    test('約回診也一樣；選過的深色會一直記著', async ({ page }) => {
      await openBooking(page, { slots: openSlots('2027-01-13', 30) });
      await page.locator('#theme-picker').selectOption('dark');
      await toReturnForm(page, press);
      await page.locator('#patient-note').fill(NOTE);
      expect(await kept(page)).toEqual({
        progress: '',
        sends: 0,
        pass: 'return_session_synthetic',
        theme: 'dark'
      });
      await submitBooking(page, press);
      expect((await kept(page)).theme).toBe('dark');
      await page.reload();
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    });
  });
});
