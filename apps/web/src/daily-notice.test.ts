import { expect, it } from 'vitest';
import {
  DAILY_NOTICE_COPY,
  dailyNoticeDateLabel,
  dailyNoticeItems,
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

it('提醒逐項列出待辦，0 筆的項目不列', () => {
  const text = dailyNoticeMessage({ today: 8, overdue: 2 });
  expect(dailyNoticeItems({ today: 8, overdue: 2 })).toEqual([
    '今天有 8 筆預約待處理',
    '2 筆已過預約時間仍未處理'
  ]);
  expect(text).not.toContain('・');
  // 「要求取消」已拿掉：就算資料裡還有舊的數字，也不會出現在提醒裡。
  expect(dailyNoticeItems({ today: 0, cancellations: 5 })).toEqual([]);
  expect(text.endsWith(DAILY_NOTICE_COPY.note)).toBe(true);
});

it('三項都是 0 時只說沒有待處理事項', () => {
  const text = dailyNoticeMessage({ today: 0, overdue: 0 });
  expect(text).toBe(`${DAILY_NOTICE_COPY.empty}\n\n${DAILY_NOTICE_COPY.note}`);
});

it('更早的沒讀到時不說沒有待處理事項', () => {
  for (const overdue of [0, 2]) {
    const text = dailyNoticeMessage({ today: 0, overdue, unread: true });
    expect(text).toContain('這次沒有讀到');
    expect(text).not.toContain(DAILY_NOTICE_COPY.empty);
  }
});

it('標題帶台北日期與星期', () => {
  expect(DAILY_NOTICE_COPY.title(dailyNoticeDateLabel('2026-12-07'))).toBe(
    '今日提醒（12月7日 星期一）'
  );
});

it('患者自行取消另列一項，0 筆不列', () => {
  const text = dailyNoticeMessage({
    today: 0,
    overdue: 0,
    patientCancelled: 3
  });
  expect(
    dailyNoticeItems({ today: 0, overdue: 0, patientCancelled: 3 })
  ).toEqual(['3 筆預約患者已自行取消']);
  expect(text).not.toContain(DAILY_NOTICE_COPY.empty);
  expect(dailyNoticeItems({ today: 1, overdue: 0 }).join()).not.toContain(
    '患者已自行取消'
  );
});
