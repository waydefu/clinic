import { expect, it } from 'vitest';
import {
  DAILY_NOTICE_COPY,
  dailyNoticeMessage,
  takeDailyNotice
} from '../public/modules/daily-notice.js';

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value)
  };
}

it('每個帳號每個台北日只提醒一次，隔天再提醒', () => {
  const storage = memoryStorage();
  expect(takeDailyNotice('staff_a', '2026-12-06', storage)).toBe(true);
  expect(takeDailyNotice('staff_a', '2026-12-06', storage)).toBe(false);
  expect(takeDailyNotice('staff_b', '2026-12-06', storage)).toBe(true);
  expect(takeDailyNotice('staff_a', '2026-12-07', storage)).toBe(true);
});

it('儲存空間不能用時照樣提醒', () => {
  const broken = {
    getItem: () => {
      throw new Error('denied');
    },
    setItem: () => {
      throw new Error('denied');
    }
  };
  expect(takeDailyNotice('staff_a', '2026-12-06', broken)).toBe(true);
});

it('讀取 globalThis.localStorage 本身就丟錯（SecurityError）時照樣提醒', () => {
  const descriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    'localStorage'
  );
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get: () => {
      throw new Error('SecurityError');
    }
  });
  try {
    expect(takeDailyNotice('staff_a', '2026-12-06')).toBe(true);
  } finally {
    if (descriptor)
      Object.defineProperty(globalThis, 'localStorage', descriptor);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  }
});

it('提醒文字來自單一常數，內容含今日件數', () => {
  const text = dailyNoticeMessage({ today: 3, cancellations: 1, overdue: 0 });
  expect(text).toContain('3 筆預約');
  expect(text).toContain(DAILY_NOTICE_COPY.note);
});
