// 試營運遮罩讀回工具（docs/plans/2026-12-08-shadow-trial-plan.md 第 3 節）。
// 在資料所在處執行（負責人終端機），只輸出第 1 級統計：筆數、分布與「格式樣式」。
// 樣式把文字換成字元類別（H3＝三個中文字、D10＝十位數字），只保留白名單內的固定詞，
// 所以姓名、電話、生日、說明原文都不會出現在輸出。錯誤只輸出原因代碼，不帶任何內容。
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { extractCalendarContact } from '../apps/web/public/vendor/domain/calendar-sync.js';

const API_BASE = 'https://www.googleapis.com/calendar/v3';
const TIME_ZONE = 'Asia/Taipei';
const MAX_RANGE_DAYS = 400;
// 期間太短或筆數太少時，分布等於單筆紀錄，拒絕輸出。
const MIN_RANGE_DAYS = 28;
export const MIN_EVENTS = 20;
const MAX_PAGES = 50;
export const DEFAULT_MIN_COUNT = 5;
const STATUSES = new Set(['confirmed', 'tentative', 'cancelled']);
const MAX_SHAPE_TOKENS = 30;

// 只收兩字以上的服務與行政用語；單字會洩漏姓名用字，不收。
// 樣式只在整段中文全由這些詞組成時才顯示用語，避免和姓名相鄰時帶出姓名用字。
export const KEYWORDS = Object.freeze(
  [
    '初診',
    '回診',
    '複診',
    '止鼾',
    '醫美',
    '鼻回',
    '喉回',
    '諮詢',
    '術後',
    '拆線',
    '手術',
    '雷射',
    '療程',
    '取消',
    '改期',
    '未到',
    '爽約',
    '保留',
    '時段',
    '電話',
    '備註',
    '自費',
    '健保',
    '確認',
    '報到',
    '已到'
  ].sort((a, b) => b.length - a.length)
);

const PUNCTUATION = new Set(
  '/／-－()（）:：,，、.。+＋~～*＊#＃⚠[]【】「」?？!！@&|<>='.split('')
);

export class SafeError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function hanRunTokens(run) {
  const tokens = [];
  for (let index = 0; index < run.length;) {
    const keyword = KEYWORDS.find((word) => run.startsWith(word, index));
    if (keyword === undefined) {
      const length = Array.from(run).length;
      return [length > 4 ? 'H5+' : `H${length}`];
    }
    tokens.push(`「${keyword}」`);
    index += keyword.length;
  }
  return tokens;
}

/** 文字 → 樣式；輸出只含類別代碼、白名單用語與白名單標點。 */
export function shapeOf(text) {
  const tokens = [];
  const pattern =
    /(\p{Script=Han}+)|([A-Za-z]+)|([0-9０-９]+)|([\s\u3000]+)|(.)/gsu;
  for (const match of text.matchAll(pattern)) {
    const [, han, latin, digits, space, other] = match;
    if (han !== undefined) tokens.push(...hanRunTokens(han));
    else if (latin !== undefined) tokens.push(`L${Math.min(latin.length, 5)}`);
    else if (digits !== undefined) tokens.push(`D${digits.length}`);
    else if (space !== undefined) tokens.push('_');
    else tokens.push(PUNCTUATION.has(other) ? other : '¤');
  }
  if (tokens.length > MAX_SHAPE_TOKENS)
    return `${tokens.slice(0, MAX_SHAPE_TOKENS).join(' ')} …`;
  return tokens.join(' ');
}

function plainDescription(html) {
  return html
    .replace(/<br\s*\/?>/giu, '\n')
    .replace(/<\/(p|div|li)>/giu, '\n')
    .replace(/<[^>]*>/gu, '')
    .replace(/&nbsp;/gu, ' ');
}

const taipeiParts = new Intl.DateTimeFormat('en-CA', {
  timeZone: TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23'
});

function localParts(ms) {
  const parts = Object.fromEntries(
    taipeiParts.formatToParts(new Date(ms)).map((p) => [p.type, p.value])
  );
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    weekday: parts.weekday,
    hour: parts.hour,
    minute: parts.minute
  };
}

function bump(map, key, by = 1) {
  map.set(key, (map.get(key) ?? 0) + by);
}

// 樣式少於 minCount 筆的合併成「其他」，罕見樣式不單獨列出。
function thresholded(map, minCount) {
  const shown = {};
  let otherKinds = 0;
  let otherCount = 0;
  for (const [key, count] of [...map].sort((a, b) => b[1] - a[1])) {
    if (count >= minCount) shown[key] = count;
    else {
      otherKinds += 1;
      otherCount += count;
    }
  }
  return { shown, other: { kinds: otherKinds, count: otherCount } };
}

// 每個分布都一樣：少於 minCount 筆的格子合併成 other。
function folded(map, minCount) {
  const result = {};
  let other = 0;
  for (const [key, count] of [...map].sort((a, b) =>
    String(a[0]).localeCompare(b[0])
  )) {
    if (count >= minCount) result[key] = count;
    else other += count;
  }
  if (other > 0) result.other = (result.other ?? 0) + other;
  return result;
}

function minuteBucket(minute) {
  return ['00', '15', '30', '45'].includes(minute) ? minute : 'other';
}

function contactDiagnosis(title) {
  const compact = title.replace(/[-\s\u3000]/gu, '');
  const phones = compact.match(/09\d{8}/gu)?.length ?? 0;
  if (extractCalendarContact(title) !== undefined) return 'phone+birthday';
  if (phones === 0) return 'no_phone';
  if (phones > 1) return 'multiple_phones';
  return 'birthday_missing_or_ambiguous';
}

/** 事件陣列 → 第 1 級統計。只讀需要的欄位，其餘欄位一律忽略。 */
export function summarizeEvents(events, { minCount = DEFAULT_MIN_COUNT } = {}) {
  const status = new Map();
  const titleShapes = new Map();
  const titleSegments = new Map();
  const contact = new Map();
  const keywordHits = new Map();
  const durations = new Map();
  const startMinute = new Map();
  const startHour = new Map();
  const weekday = new Map();
  const perDay = new Map();
  const descriptionLines = new Map();
  const descriptionLineShapes = new Map();
  const attendees = new Map();
  const colors = new Map();
  let allDay = 0;
  let recurring = 0;
  let withDescription = 0;
  let phoneInDescription = 0;
  let withLocation = 0;
  let timeUnreadable = 0;

  for (const event of events) {
    bump(status, STATUSES.has(event.status) ? event.status : 'other');
    if (typeof event.recurringEventId === 'string') recurring += 1;
    if (typeof event.location === 'string' && event.location.trim() !== '')
      withLocation += 1;
    const attendeeCount = Array.isArray(event.attendees)
      ? event.attendees.length
      : 0;
    bump(attendees, attendeeCount >= 3 ? '3+' : String(attendeeCount));
    bump(
      colors,
      event.colorId === undefined
        ? 'default'
        : /^\d{1,2}$/u.test(String(event.colorId))
          ? String(event.colorId)
          : 'other'
    );

    const title = typeof event.summary === 'string' ? event.summary : '';
    bump(titleShapes, title === '' ? '（空白）' : shapeOf(title));
    bump(titleSegments, String(title.split(/[/／]/u).length));
    bump(contact, contactDiagnosis(title));
    for (const word of KEYWORDS)
      if (title.includes(word)) bump(keywordHits, word);

    if (typeof event.description === 'string' && event.description !== '') {
      withDescription += 1;
      const text = plainDescription(event.description);
      if (/09\d{8}/u.test(text.replace(/[-\s\u3000]/gu, '')))
        phoneInDescription += 1;
      const lines = text.split('\n').filter((line) => line.trim() !== '');
      bump(descriptionLines, lines.length >= 5 ? '5+' : String(lines.length));
      for (const line of lines)
        bump(descriptionLineShapes, shapeOf(line.trim()));
    }

    if (typeof event.start?.date === 'string') {
      allDay += 1;
      continue;
    }
    const startMs = Date.parse(event.start?.dateTime ?? '');
    const endMs = Date.parse(event.end?.dateTime ?? '');
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
      timeUnreadable += 1;
      continue;
    }
    const minutes = Math.round((endMs - startMs) / 60_000);
    bump(durations, minutes > 240 ? '240+' : String(minutes));
    const local = localParts(startMs);
    bump(startMinute, minuteBucket(local.minute));
    bump(startHour, local.hour);
    bump(weekday, local.weekday);
    bump(perDay, local.date);
  }

  const dayCounts = [...perDay.values()].sort((a, b) => a - b);
  return {
    level: 1,
    events: events.length,
    status: folded(status, minCount),
    allDay,
    recurringInstances: recurring,
    timeUnreadable,
    title: {
      shapes: thresholded(titleShapes, minCount),
      segmentsBySlash: folded(titleSegments, minCount),
      phoneAndBirthday: folded(contact, minCount),
      keywords: folded(keywordHits, minCount)
    },
    description: {
      events: withDescription,
      withPhone: phoneInDescription,
      lines: folded(descriptionLines, minCount),
      lineShapes: thresholded(descriptionLineShapes, minCount)
    },
    withLocation,
    attendees: folded(attendees, minCount),
    colorIds: folded(colors, minCount),
    durationMinutes: folded(durations, minCount),
    startMinute: folded(startMinute, minCount),
    startHour: folded(startHour, minCount),
    weekday: folded(weekday, minCount),
    perDay: {
      days: dayCounts.length,
      max: dayCounts.at(-1) ?? 0,
      median:
        dayCounts.length === 0 ? 0 : dayCounts[Math.floor(dayCounts.length / 2)]
    },
    minCount
  };
}

function parseArgs(argv) {
  const args = { command: argv[0] };
  for (let index = 1; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!['--from', '--to', '--min-count'].includes(key) || value === undefined)
      throw new SafeError('BAD_ARGUMENTS');
    args[key.slice(2)] = value;
  }
  return args;
}

/** 台北日期區間 → RFC 3339；`to` 含當天。 */
export function readRange(from, to) {
  const date = /^\d{4}-\d{2}-\d{2}$/u;
  if (!date.test(from ?? '') || !date.test(to ?? ''))
    throw new SafeError('BAD_RANGE');
  const start = Date.parse(`${from}T00:00:00+08:00`);
  const end = Date.parse(`${to}T00:00:00+08:00`) + 86_400_000;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start)
    throw new SafeError('BAD_RANGE');
  const days = (end - start) / 86_400_000;
  if (days > MAX_RANGE_DAYS) throw new SafeError('RANGE_TOO_LONG');
  if (days < MIN_RANGE_DAYS) throw new SafeError('RANGE_TOO_SHORT');
  return {
    timeMin: new Date(start).toISOString(),
    timeMax: new Date(end).toISOString()
  };
}

// 只向日曆要統計需要的欄位；不要求建立者、參加者信箱等。
const FIELDS =
  'items(status,summary,description,start,end,recurringEventId,location,colorId,attendees(responseStatus)),nextPageToken';

export async function fetchEvents({
  calendarId,
  token,
  range,
  fetchImpl = fetch
}) {
  const events = [];
  let pageToken;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const query = new URLSearchParams({
      timeMin: range.timeMin,
      timeMax: range.timeMax,
      singleEvents: 'true',
      showDeleted: 'false',
      maxResults: '2500',
      fields: FIELDS
    });
    if (pageToken !== undefined) query.set('pageToken', pageToken);
    let response;
    try {
      response = await fetchImpl(
        `${API_BASE}/calendars/${encodeURIComponent(calendarId)}/events?${query}`,
        { headers: { authorization: `Bearer ${token}` } }
      );
    } catch {
      throw new SafeError('CALENDAR_NETWORK');
    }
    // 不讀錯誤回應的內容：可能含日曆名稱或帳號。
    if (!response.ok) throw new SafeError(`CALENDAR_HTTP_${response.status}`);
    let body;
    try {
      body = await response.json();
    } catch {
      throw new SafeError('CALENDAR_BAD_JSON');
    }
    if (!Array.isArray(body?.items)) throw new SafeError('CALENDAR_BAD_JSON');
    events.push(...body.items);
    pageToken =
      typeof body.nextPageToken === 'string' ? body.nextPageToken : undefined;
    if (pageToken === undefined) return { events, truncated: false };
  }
  return { events, truncated: true };
}

export async function run({ argv, env, fetchImpl = fetch }) {
  const args = parseArgs(argv);
  if (args.command !== 'calendar-shape') throw new SafeError('UNKNOWN_COMMAND');
  const token = env.TRIAL_CALENDAR_ACCESS_TOKEN;
  const calendarId = env.TRIAL_CALENDAR_ID;
  if (typeof token !== 'string' || token === '')
    throw new SafeError('MISSING_TOKEN');
  if (typeof calendarId !== 'string' || calendarId === '')
    throw new SafeError('MISSING_CALENDAR_ID');
  const minCount =
    args['min-count'] === undefined
      ? DEFAULT_MIN_COUNT
      : Number(args['min-count']);
  if (!Number.isSafeInteger(minCount) || minCount < 5 || minCount > 100)
    throw new SafeError('BAD_MIN_COUNT');
  const range = readRange(args.from, args.to);
  const { events, truncated } = await fetchEvents({
    calendarId,
    token,
    range,
    fetchImpl
  });
  if (events.length < MIN_EVENTS) throw new SafeError('TOO_FEW_EVENTS');
  return {
    ...summarizeEvents(events, { minCount }),
    range: { from: args.from, to: args.to },
    truncated
  };
}

/** 任何錯誤只回原因代碼；非預期錯誤一律 INTERNAL，不印訊息與堆疊。 */
export function safeErrorOutput(error) {
  return { error: error instanceof SafeError ? error.code : 'INTERNAL' };
}

function invokedDirectly() {
  try {
    return (
      import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
    );
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  const fail = (error) => {
    process.stdout.write(`${JSON.stringify(safeErrorOutput(error))}\n`);
    process.exit(1);
  };
  process.on('uncaughtException', fail);
  process.on('unhandledRejection', fail);
  run({ argv: process.argv.slice(2), env: process.env })
    .then((report) =>
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    )
    .catch(fail);
}
