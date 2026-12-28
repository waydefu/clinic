import { EventEmitter } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hold } from '../tests/e2e/support/hold.ts';
import { finishDownloadsBeforeLeaving } from '../tests/e2e/support/test.ts';

function fakePage() {
  const page = new EventEmitter();
  page.left = [];
  page.load = () => {};
  page.at = 'about:blank';
  page.url = () => page.at;
  // 現在掛著的攔截，以及每次換頁當下掛著幾個。
  page.routes = [];
  page.routesWhenLeaving = [];
  page.route = async (url, handler) => {
    page.routes.push({ url, handler });
  };
  page.unroute = async (url, handler) => {
    page.routes = page.routes.filter(
      (route) => route.url !== url || route.handler !== handler
    );
  };
  page.goto = async (url) => {
    page.routesWhenLeaving.push(page.routes.length);
    page.left.push({ url, at: Date.now() });
    page.load();
    page.at = url;
  };
  page.reload = async () => {
    page.routesWhenLeaving.push(page.routes.length);
    page.left.push({ url: 'reload', at: Date.now() });
  };
  for (const name of ['goBack', 'goForward'])
    page[name] = async () => {
      page.routesWhenLeaving.push(page.routes.length);
      page.left.push({ url: name, at: Date.now() });
    };
  page.evaluate = async () => {};
  finishDownloadsBeforeLeaving(page);
  return page;
}

function download(page, startsAt, endsAt) {
  const request = { isNavigationRequest: () => false };
  setTimeout(() => page.emit('request', request), startsAt);
  if (endsAt !== undefined)
    setTimeout(() => page.emit('requestfinished', request), endsAt);
}

describe('WebKit 測試離開一頁之前', () => {
  beforeEach(() => vi.useFakeTimers({ now: 0 }));
  afterEach(() => vi.useRealTimers());

  it('第一次開頁不等', async () => {
    const page = fakePage();
    await page.goto('/staff');
    expect(page.left).toEqual([{ url: '/staff', at: 0 }]);
  });

  it('下載結束後隔一小段時間才開始的下一批，也會等它載完', async () => {
    const page = fakePage();
    download(page, 0, 20);
    // 員工頁的「今日提醒」等登入動畫收掉才載入，實測隔了 0.23 秒。
    download(page, 254, 300);
    await vi.advanceTimersByTimeAsync(221);
    const leaving = page.goto('/staff');
    await vi.advanceTimersByTimeAsync(3_000);
    await leaving;
    expect(page.left).toHaveLength(1);
    expect(page.left[0].at).toBeGreaterThanOrEqual(300);
  });

  it.each(['goBack', 'goForward'])(
    '%s 也等下載結束：維護者工具頁載完 0.13 秒後才載「今日提醒」',
    async (leave) => {
      const page = fakePage();
      download(page, 0, 20);
      download(page, 150, 190);
      await vi.advanceTimersByTimeAsync(140);
      const leaving = page[leave]();
      await vi.advanceTimersByTimeAsync(3_000);
      await leaving;
      expect(page.left).toHaveLength(1);
      expect(page.left[0].at).toBeGreaterThanOrEqual(190);
    }
  );

  it('早就沒有下載的頁面直接離開', async () => {
    const page = fakePage();
    download(page, 0, 20);
    await vi.advanceTimersByTimeAsync(1_000);
    await page.reload();
    expect(page.left).toEqual([{ url: 'reload', at: 1_000 }]);
  });

  it('已經載好的頁面，漏報結束的開頁請求不算還在下載', async () => {
    const page = fakePage();
    const load = page.load;
    page.load = () => {
      load();
      page.emit('request', { isNavigationRequest: () => true });
    };
    await page.goto('/staff');
    await vi.advanceTimersByTimeAsync(1_000);
    const leaving = page.goto('/staff#overview');
    await vi.advanceTimersByTimeAsync(5_000);
    await leaving;
    expect(page.left[1].at).toBe(1_000);
  });

  it('離開之後不再等上一頁的請求', async () => {
    const page = fakePage();
    download(page, 0);
    await vi.advanceTimersByTimeAsync(100);
    const leaving = page.goto('/staff');
    await vi.advanceTimersByTimeAsync(5_000);
    await leaving;
    await page.reload();
    expect(page.left.map(({ at }) => at)).toEqual([3_100, 5_100]);
  });

  it('故意扣住不回的請求最多等 3 秒', async () => {
    const page = fakePage();
    download(page, 0);
    await vi.advanceTimersByTimeAsync(100);
    const leaving = page.goto('/staff');
    await vi.advanceTimersByTimeAsync(5_000);
    await leaving;
    expect(page.left).toEqual([{ url: '/staff', at: 3_100 }]);
  });

  it('用 `hold` 扣住的不等，其他下載照樣等；放行以後就和一般的一樣', async () => {
    const page = fakePage();
    const request = { isNavigationRequest: () => false };
    let release;
    page.emit('request', request);
    void hold(
      { request: () => request },
      new Promise((resolve) => (release = resolve))
    );
    download(page, 100, 700);
    await vi.advanceTimersByTimeAsync(200);
    const leaving = page.goto('/staff');
    await vi.advanceTimersByTimeAsync(5_000);
    await leaving;
    // 另一個下載 700 毫秒結束，再安靜半秒。
    expect(page.left[0].at).toBeGreaterThanOrEqual(1_200);
    expect(page.left[0].at).toBeLessThan(1_300);

    page.emit('request', request);
    release();
    await vi.advanceTimersByTimeAsync(0);
    const again = page.reload();
    await vi.advanceTimersByTimeAsync(5_000);
    await again;
    expect(page.left[1].at).toBe(5_200 + 3_000);
  });
});

describe('WebKit 新分頁第一次開頁', () => {
  it('開頁當下掛著一個攔截，但不經手任何請求，開完就拿掉', async () => {
    const page = fakePage();
    let hung = [];
    page.load = () => (hung = page.routes.map(({ url }) => url));
    await page.goto('/staff');
    expect(page.routesWhenLeaving).toEqual([1]);
    expect(hung).toEqual(['about:nothing']);
    expect(page.routes).toEqual([]);
  });

  it('換到新的一頁就拿掉，不等它載完', async () => {
    const page = fakePage();
    let loading;
    page.load = () => {
      page.emit('framenavigated', {});
      loading = page.routes.length;
    };
    await page.goto('/staff');
    expect(loading).toBe(0);
    expect(page.listenerCount('framenavigated')).toBe(0);
  });

  it('測試自己先註冊的攔截留著', async () => {
    const page = fakePage();
    const own = { url: '**/v1/**', handler: () => {} };
    await page.route(own.url, own.handler);
    await page.goto('/staff');
    expect(page.routesWhenLeaving).toEqual([2]);
    expect(page.routes).toEqual([own]);
  });

  it('開頁失敗也會拿掉，錯誤照原樣丟出；還停在空白頁就再掛一次', async () => {
    const page = fakePage();
    page.load = () => {
      throw new Error('page.goto: Timeout 30000ms exceeded.');
    };
    await expect(page.goto('/staff')).rejects.toThrow('page.goto: Timeout');
    expect(page.routes).toEqual([]);
    expect(page.listenerCount('framenavigated')).toBe(0);
    page.load = () => {};
    await page.goto('/staff');
    expect(page.routesWhenLeaving).toEqual([1, 1]);
    expect(page.routes).toEqual([]);
  });

  it('分頁已經關掉、攔截拿不掉時，丟出的仍是開頁的錯誤', async () => {
    const page = fakePage();
    page.load = () => {
      page.unroute = async () => {
        throw new Error('page.unroute: Target page has been closed');
      };
      throw new Error('page.goto: Test timeout of 30000ms exceeded.');
    };
    await expect(page.goto('/staff')).rejects.toThrow('page.goto: Test');
    expect(page.routesWhenLeaving).toEqual([1]);
  });

  it('瀏覽器晚回覆時，等攔截真的拿掉才算開完：測試接著掛的不會被清掉', async () => {
    const page = fakePage();
    // Playwright 收到回覆後才把攔截清單整份換掉；找不到要拿掉的那一個就立刻返回。
    page.unroute = async (url, handler) => {
      const kept = page.routes.filter(
        (route) => route.url !== url || route.handler !== handler
      );
      if (page.unrouting) return;
      page.unrouting = true;
      await new Promise((resolve) => setTimeout(resolve, 20));
      page.routes = kept;
    };
    page.load = () => page.emit('framenavigated');
    const mine = () => {};
    await page.goto('/staff');
    await page.route('**/v1/bookings', mine);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(page.routes).toEqual([{ url: '**/v1/bookings', handler: mine }]);
  });

  it('之後換頁、重新整理、上一頁、下一頁都不掛', async () => {
    const page = fakePage();
    await page.goto('/staff');
    await page.goto('/booking');
    await page.reload();
    await page.goBack();
    await page.goForward();
    expect(page.routesWhenLeaving).toEqual([1, 0, 0, 0, 0]);
  });

  it('只看分頁現在是不是空白頁：已經有內容的彈出分頁不掛', async () => {
    const blank = fakePage();
    const popup = fakePage();
    popup.at = 'http://127.0.0.1:3210/privacy';
    await blank.goto('/staff');
    await popup.goto('/staff');
    expect(blank.routesWhenLeaving).toEqual([1]);
    expect(popup.routesWhenLeaving).toEqual([0]);
  });
});

// 每條測試的瀏覽器一開始就是空的：開頁之後「清空再重新載入」沒有用，還會在下載途中換頁，
// WebKit 偶爾就卡住（同檔開頭的 #861）。
const CLEAR_THEN_RELOAD =
  /Storage\.clear\(\)[;\s})]*(?:\/\/[^\n]*\s*)*await \w+\.reload\(/g;

/** 真的需要的，每一處一個理由。 */
const NEEDED = {
  'support/workbench.ts': ['先看有沒有殘留，真的有才清掉並重新載入'],
  'patient-booking.spec.ts': [
    '開頁之後才把時鐘撥到週五傍晚，要重新載入才用新的時間畫時段',
    '開頁之後才把時鐘撥到月中，要重新載入才用新的時間畫時段',
    '同一條測試換第二個寬度，清掉前一次填到一半的進度'
  ],
  'performance.spec.ts': ['量的就是第二次載入的時間']
};

describe('開頁之後不多載入一次', () => {
  const tests = new URL('../tests/e2e/', import.meta.url);
  const found = (source) => source.match(CLEAR_THEN_RELOAD)?.length ?? 0;

  it('「清空 → 重新載入」只有名單上那幾處', () => {
    const counted = Object.fromEntries(
      readdirSync(tests, { recursive: true, encoding: 'utf8' })
        .filter((file) => file.endsWith('.ts'))
        .map((file) => [
          file,
          found(readFileSync(new URL(file, tests), 'utf8'))
        ])
        .filter(([, count]) => count > 0)
    );
    expect(counted).toEqual(
      Object.fromEntries(
        Object.entries(NEEDED).map(([file, why]) => [file, why.length])
      )
    );
  });

  it.each([
    'await page.evaluate(() => window.localStorage.clear());\nawait page.reload();',
    'await page.evaluate(() => {\n  localStorage.clear();\n});\n// 說明\nawait page.reload();',
    'await page.evaluate(() => sessionStorage.clear());\n\nawait other.reload({ waitUntil: "load" });'
  ])('認得出這種寫法：%s', (source) => {
    expect(found(source)).toBe(1);
  });

  it('清空之後先做了別的才重新載入，不算', () => {
    expect(
      found(
        'await page.evaluate(() => sessionStorage.clear());\nawait seed(page);\nawait page.reload();'
      )
    ).toBe(0);
  });
});
