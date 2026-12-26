import { describe, expect, it } from 'vitest';

import {
  SafeError,
  fetchEvents,
  readRange,
  run,
  safeErrorOutput,
  shapeOf,
  summarizeEvents
} from './trial-readback.mjs';

// 合成值：測試甲、測試乙與 0900000001 這類代號，不是真實或擬真資料。
const SECRET_TEXTS = [
  '測試甲',
  '測試乙',
  '0900000001',
  '0900000002',
  '0101',
  '說明原文丙',
  '地點丁',
  'attendee@example.test',
  'creator@example.test',
  'TOKEN-SYNTHETIC'
];

const timed = (summary, start, minutes, extra = {}) => ({
  status: 'confirmed',
  summary,
  start: { dateTime: start },
  end: {
    dateTime: new Date(Date.parse(start) + minutes * 60_000).toISOString()
  },
  ...extra
});

const EVENTS = [
  timed('AS/止鼾初診/測試甲0900000001 0101', '2030-01-02T14:00:00+08:00', 30, {
    description: '說明原文丙<br>0900000001',
    location: '地點丁',
    attendees: [{ email: 'attendee@example.test', responseStatus: 'accepted' }],
    creator: { email: 'creator@example.test' },
    unexpectedField: '測試乙'
  }),
  timed('AS/止鼾初診/測試乙0900000002 0101', '2030-01-02T14:30:00+08:00', 30),
  timed('LI/醫美回診/測試甲0900000001 0101', '2030-01-03T15:15:00+08:00', 60),
  timed('測試乙', '2030-01-03T16:00:00+08:00', 30),
  {
    status: 'confirmed',
    summary: '休診',
    start: { date: '2030-01-05' },
    end: { date: '2030-01-06' }
  }
];

describe('shapeOf', () => {
  it('keeps only character classes, allowlisted words and punctuation', () => {
    expect(shapeOf('AS/止鼾初診/測試甲0900000001 0101')).toBe(
      'L2 / 「止鼾」 「初診」 / H3 D10 _ D4'
    );
  });

  it('never emits single Han characters from names, even next to keywords', () => {
    expect(shapeOf('測試甲止鼾')).toBe('H5+');
    expect(shapeOf('林保留 0900000001')).toBe('H3 _ D10');
    expect(shapeOf('\u{20000}\u{20001}')).toBe('H2');
    expect(shapeOf('⚠ 12:00-13:00 保留時段(午休)')).toBe(
      '⚠ _ D2 : D2 - D2 : D2 _ 「保留」 「時段」 ( H2 )'
    );
  });

  it('maps unknown symbols and caps long text', () => {
    expect(shapeOf('😀')).toBe('¤');
    expect(shapeOf('甲 '.repeat(40)).endsWith('…')).toBe(true);
  });
});

describe('summarizeEvents', () => {
  const report = summarizeEvents(EVENTS, { minCount: 2 });
  const text = JSON.stringify(report);

  it('contains no input text, contact value or unexpected field', () => {
    for (const secret of SECRET_TEXTS) expect(text).not.toContain(secret);
  });

  it('reports shapes above the threshold and folds the rest', () => {
    expect(
      report.title.shapes.shown['L2 / 「止鼾」 「初診」 / H3 D10 _ D4']
    ).toBe(2);
    expect(report.title.shapes.other).toEqual({ kinds: 3, count: 3 });
  });

  it('diagnoses phone and birthday extraction with the domain rule', () => {
    expect(report.title.phoneAndBirthday).toEqual({
      'phone+birthday': 3,
      no_phone: 2
    });
  });

  it('counts times in Taipei and separates all-day events', () => {
    expect(report.allDay).toBe(1);
    expect(report.durationMinutes).toEqual({ 30: 3, other: 1 });
    expect(report.startMinute).toEqual({ '00': 2, other: 2 });
    expect(report.weekday).toEqual({ Thu: 2, Wed: 2 });
    expect(report.perDay).toEqual({ days: 2, max: 2, median: 2 });
    expect(report.description).toMatchObject({ events: 1, withPhone: 1 });
    expect(report.withLocation).toBe(1);
  });

  it('folds small cells in every distribution and allowlists enum values', () => {
    const odd = summarizeEvents(
      [
        ...EVENTS,
        timed('x', '2030-01-04T09:00:00+08:00', 30, {
          status: '測試甲0900000001',
          colorId: '地點丁'
        })
      ],
      { minCount: 2 }
    );
    const oddText = JSON.stringify(odd);
    for (const secret of SECRET_TEXTS) expect(oddText).not.toContain(secret);
    expect(odd.status).toEqual({ confirmed: 5, other: 1 });
    expect(odd.colorIds).toEqual({ default: 5, other: 1 });
    expect(odd.startHour).toEqual({ 14: 2, other: 3 });
  });
});

describe('readRange', () => {
  it('converts Taipei dates and includes the end date', () => {
    expect(readRange('2030-01-01', '2030-01-28')).toEqual({
      timeMin: '2029-12-31T16:00:00.000Z',
      timeMax: '2030-01-28T16:00:00.000Z'
    });
  });

  it('refuses malformed, reversed and over-long ranges', () => {
    expect(() => readRange('2030-1-1', '2030-01-02')).toThrow('BAD_RANGE');
    expect(() => readRange('2030-01-02', '2030-01-01')).toThrow('BAD_RANGE');
    expect(() => readRange('2030-01-01', '2031-03-01')).toThrow(
      'RANGE_TOO_LONG'
    );
    expect(() => readRange('2030-01-01', '2030-01-01')).toThrow(
      'RANGE_TOO_SHORT'
    );
  });
});

describe('fetchEvents and run', () => {
  const env = {
    TRIAL_CALENDAR_ACCESS_TOKEN: 'TOKEN-SYNTHETIC',
    TRIAL_CALENDAR_ID: 'synthetic@group.calendar.google.com'
  };
  const argv = ['calendar-shape', '--from', '2030-01-01', '--to', '2030-01-31'];

  it('follows pages, asks only for the needed fields and sends the token as a header', async () => {
    const calls = [];
    const many = Array.from({ length: 4 }, () => EVENTS).flat();
    const pages = [
      { items: many.slice(0, 8), nextPageToken: 'p2' },
      { items: many.slice(8) }
    ];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      return {
        ok: true,
        status: 200,
        json: async () => pages[calls.length - 1]
      };
    };
    const report = await run({ argv, env, fetchImpl });
    expect(report.events).toBe(20);
    expect(report.truncated).toBe(false);
    expect(calls).toHaveLength(2);
    expect(calls[1].url).toContain('pageToken=p2');
    expect(calls[0].url).not.toContain('TOKEN-SYNTHETIC');
    expect(decodeURIComponent(calls[0].url)).not.toMatch(/creator|email/u);
    expect(calls[0].init.headers.authorization).toBe('Bearer TOKEN-SYNTHETIC');
    const text = JSON.stringify(report);
    for (const secret of SECRET_TEXTS) expect(text).not.toContain(secret);
    expect(text).not.toContain('synthetic@group');
  });

  it('turns an HTTP error into a code without reading the body', async () => {
    let bodyRead = false;
    const fetchImpl = async () => ({
      ok: false,
      status: 403,
      json: async () => {
        bodyRead = true;
        return { error: '測試甲' };
      }
    });
    await expect(run({ argv, env, fetchImpl })).rejects.toThrow(
      'CALENDAR_HTTP_403'
    );
    expect(bodyRead).toBe(false);
  });

  it('refuses missing credentials and unknown commands', async () => {
    await expect(run({ argv, env: {} })).rejects.toThrow('MISSING_TOKEN');
    await expect(
      run({ argv: ['dump'], env, fetchImpl: async () => ({}) })
    ).rejects.toThrow('UNKNOWN_COMMAND');
    await expect(
      run({ argv: [...argv, '--min-count', '4'], env })
    ).rejects.toThrow('BAD_MIN_COUNT');
  });

  it('refuses to summarise too few events', async () => {
    const fetchImpl = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ items: EVENTS })
    });
    await expect(run({ argv, env, fetchImpl })).rejects.toThrow(
      'TOO_FEW_EVENTS'
    );
  });

  it('marks the result truncated after the page cap', async () => {
    const fetchImpl = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ items: [], nextPageToken: 'more' })
    });
    const result = await fetchEvents({
      calendarId: 'x',
      token: 't',
      range: readRange('2030-01-01', '2030-01-31'),
      fetchImpl
    });
    expect(result.truncated).toBe(true);
  });
});

describe('safeErrorOutput', () => {
  it('keeps the code of a SafeError and hides every other message', () => {
    expect(safeErrorOutput(new SafeError('BAD_RANGE'))).toEqual({
      error: 'BAD_RANGE'
    });
    expect(safeErrorOutput(new TypeError('測試甲 0900000001'))).toEqual({
      error: 'INTERNAL'
    });
  });
});
