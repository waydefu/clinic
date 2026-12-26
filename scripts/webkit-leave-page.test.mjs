import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { finishDownloadsBeforeLeaving } from '../tests/e2e/support/test.ts';

function fakePage() {
  const page = new EventEmitter();
  page.left = [];
  page.load = () => {};
  page.goto = async (url) => {
    page.left.push({ url, at: Date.now() });
    page.load();
  };
  page.reload = async () => {
    page.left.push({ url: 'reload', at: Date.now() });
  };
  for (const name of ['goBack', 'goForward'])
    page[name] = async () => {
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
});
