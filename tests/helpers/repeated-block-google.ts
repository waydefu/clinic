/**
 * The calendar of a clinic as Google serves it: busy times, copies of them, and
 * those that repeat, with what staff changed on single days. It works out what
 * is closed by itself, so a test can hold the clinic against it.
 *
 * Google lists the days of a series and never the series, which can still be
 * read on its own. Of a deletion it promises an id; whatever else it may or may
 * not say is in `told`, because a promise of less is no promise of nothing:
 * https://developers.google.com/workspace/calendar/api/v3/reference/events
 */
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const TAIPEI = 8 * HOUR;
export const BLOCK = 'handmade0001';
export const GOOD_TITLE = '[忙碌] 會議';
export const BAD_TITLE = '[忙碌]';

export type Fields = Readonly<Record<string, unknown>>;
export type Time = { readonly dateTime: string } | { readonly date: string };
export interface Span {
  readonly start: Time;
  readonly end: Time;
}

/** One event of the calendar, with what staff changed on single days of it. */
export interface Entry {
  fields: Fields;
  revision: number;
  /** By the time a day has in the series, whatever it was moved to. */
  readonly days: Map<number, { fields: Fields; revision: number }>;
}

export const google = new Map<string, Entry>();
/** Days that are in no series any more: when that happened, what they were. */
const formerDays = new Map<string, { revision: number; event: Fields }>();
let revision: number;
let oldestToken: number;
/** What one list said, for the pages after its first. */
let pages: { readonly items: readonly Fields[]; readonly token: string };

/** What Google does without a promise either way. */
export interface Told {
  /**
   * What a list says about the days of a series once that is one event again,
   * starts at another time or is deleted: nothing, or that they are gone, by
   * id alone or with the series they were in.
   */
  formerDays: 'nothing' | 'id' | 'series';
  /** Whether a deletion is listed with its version. */
  hasVersions: boolean;
  /** Whether a former day can still be read on its own. */
  keepsFormerDays: boolean;
  /** Whether an event that starts to repeat is listed as deleted itself. */
  deletesSeries: boolean;
  /**
   * What is still said of a deletion besides its id: nothing more, or what the
   * event was, as the calendar of its organizer does, with or without what the
   * clinic wrote on it.
   */
  deletions: 'bare' | 'detailed' | 'marked';
  /** Whether a full read and a read alone still know of a deleted event. */
  remembersDeletions: boolean;
  /** Whether the id of a day starts with that of its series and tells the day. */
  hasPlainIds: boolean;
  /**
   * Whether a series has the day it starts on when its rule leaves that out.
   * Google does not say, and what comes of such a rule is undefined:
   * https://www.rfc-editor.org/rfc/rfc5545#section-3.8.5.3
   */
  showsStart: boolean;
  /** The events of a list in the order that Google gives them. */
  order: (items: Fields[]) => Fields[];
  pageSize: number;
  /** The time zone of the calendar, by which a list looks for whole days. */
  timeZone: number;
  /** Whether it tells the time in Taipei, and not in UTC. */
  isLocal: boolean;
  /** What Google says about when a day was in its series, unless that is right. */
  originally: Fields | undefined;
  /** Before Google answers a read; it may answer something else. */
  meanwhile: (
    read: 'a list' | 'an event',
    eventId?: string
  ) => Promise<Response | undefined> | undefined;
}
export const told = {} as Told;

export function resetGoogle(): void {
  google.clear();
  formerDays.clear();
  revision = 0;
  oldestToken = 0;
  pages = { items: [], token: '' };
  Object.assign(told, {
    formerDays: 'id',
    hasVersions: false,
    keepsFormerDays: false,
    deletesSeries: false,
    deletions: 'bare',
    remembersDeletions: true,
    hasPlainIds: true,
    showsStart: false,
    order: (items) => items,
    pageSize: 250,
    timeZone: TAIPEI,
    isLocal: false,
    originally: undefined,
    meanwhile: () => undefined
  } satisfies Told);
}
/** The clinic has to read everything again. */
export const expireToken = (): void => {
  oldestToken = revision += 1;
};

export const iso = (at: number) => new Date(at).toISOString();
const instant = (time: Time) =>
  'date' in time ? Date.parse(time.date) - TAIPEI : Date.parse(time.dateTime);
export const spanOf = ({ start, end }: Fields) => ({
  from: instant(start as Time),
  to: instant(end as Time)
});
export const timed = (from: number, to = from + 30 * MINUTE): Span => ({
  start: { dateTime: iso(from) },
  end: { dateTime: iso(to) }
});
export const wholeDay = (from: number): Span => ({
  start: { date: iso(from + TAIPEI).slice(0, 10) },
  end: { date: iso(from + TAIPEI + DAY).slice(0, 10) }
});
/** This hour in Taipei, a number of days after 2 September. */
export const at = (hour: number, days = 0) =>
  Date.parse('2026-09-02T00:00:00.000Z') - TAIPEI + days * DAY + hour * HOUR;
/** One closed time as staff see it. */
export const line = (from: number, to = from + 30 * MINUTE) => {
  const [start, end] = [from, to].map((time) => iso(time + TAIPEI));
  return `${start!.slice(5, 10)} ${start!.slice(11, 16) === '00:00' ? 'all day' : `${start!.slice(11, 16)}-${end!.slice(11, 16)}`}`;
};

export const repeats = ({ fields }: Entry) =>
  Number(
    /COUNT=(\d+)/u.exec(
      String((fields['recurrence'] as string[] | undefined)?.[0])
    )?.[1] ?? 0
  );
/** An id is opaque, whatever it looks like. */
const newId = (plain: string) =>
  told.hasPlainIds ? plain : Buffer.from(plain).toString('hex');
const dayId = (id: string, time: Time) =>
  newId(
    `${id}_${('date' in time ? time.date : iso(instant(time)).replace('.000', '')).replace(/[-:]/gu, '')}`
  );

/** The days of a series as Google shows them, those staff deleted included. */
export function daysOf(id: string, entry: Entry) {
  const { recurrence: _rule, ...fields } = entry.fields;
  const { from, to } = spanOf(fields);
  const isWholeDay = 'date' in (fields['start'] as Time);
  const first = String(entry.fields['recurrence']).endsWith('BYDAY=MO')
    ? from + ((8 - new Date(from + TAIPEI).getUTCDay()) % 7) * DAY
    : from;
  const times = Array.from(
    { length: repeats(entry) },
    (_, week) => first + week * 7 * DAY
  );
  if (told.showsStart && first !== from) times.splice(-1, 1, from);
  times.sort((one, other) => one - other);
  return times.map((time) => {
    const span = isWholeDay ? wholeDay(time) : timed(time, time + to - from);
    const own = entry.days.get(time);
    const seen = Math.max(entry.revision, own?.revision ?? 0);
    return {
      time,
      revision: seen,
      event: {
        ...fields,
        ...span,
        ...own?.fields,
        id: dayId(id, span.start),
        etag: `"r${seen}"`,
        recurringEventId: id,
        originalStartTime: told.originally ?? span.start
      }
    };
  });
}

/** Staff or the worker change an event, or every day of it at once. */
export function save(id: string, change: Fields): void {
  const entry = google.get(id);
  const before =
    entry === undefined ? [] : daysOf(id, entry).map(({ event }) => event);
  const next: Entry = {
    fields: { status: 'confirmed', ...entry?.fields, ...change },
    revision: (revision += 1),
    days: entry?.days ?? new Map<number, never>()
  };
  if (next.fields['recurrence'] === undefined) next.days.clear();
  google.set(id, next);
  const after = new Set(
    daysOf(id, next).map(({ event }) => String(event['id']))
  );
  for (const event of before)
    if (!after.has(String(event['id'])))
      formerDays.set(String(event['id']), { revision, event });
  for (const day of after) formerDays.delete(day);
  if (told.deletesSeries && before.length === 0 && after.size > 0)
    formerDays.set(id, { revision, event: { ...entry?.fields, id } });
  if (after.size === 0) formerDays.delete(id);
}
/** Staff or the worker change one day of a series only. */
export function saveDay(id: string, week: number, change: Fields): void {
  const entry = google.get(id)!;
  const { time } = daysOf(id, entry)[week]!;
  entry.days.set(time, {
    fields: { ...entry.days.get(time)?.fields, ...change },
    revision: (revision += 1)
  });
}
/** An event or a day as staff can open it in Google, and how to change it. */
export function find(id: string) {
  const entry = google.get(id);
  if (entry !== undefined)
    return {
      isSeriesGone: false,
      event: { ...entry.fields, id, etag: `"r${entry.revision}"` } as Fields,
      change: (fields: Fields) => save(id, fields)
    };
  for (const [series, of] of google) {
    const week = daysOf(series, of).findIndex(
      ({ event }) => event['id'] === id
    );
    if (week >= 0)
      return {
        isSeriesGone: of.fields['status'] === 'cancelled',
        event: {
          ...daysOf(series, of)[week]!.event,
          ...(of.fields['status'] === 'cancelled'
            ? { status: 'cancelled' }
            : {})
        } as Fields,
        change: (fields: Fields) => saveDay(series, week, fields)
      };
  }
  return undefined;
}

/** A day of no series any more, as far as Google still says anything of it. */
const formerDay = ({
  revision: changed,
  event
}: {
  revision: number;
  event: Fields;
}) =>
  deletion({ ...event, etag: `"r${changed}"` }, told.formerDays === 'series');
function deletion(event: Fields, tellsSeries: boolean): Fields {
  const {
    id,
    etag,
    recurringEventId,
    originalStartTime,
    extendedProperties,
    ...details
  } = event;
  return {
    ...(told.deletions === 'bare' ? {} : details),
    ...(told.deletions === 'marked' ? { extendedProperties } : {}),
    ...(told.hasVersions ? { etag } : {}),
    ...(tellsSeries ? { recurringEventId, originalStartTime } : {}),
    id,
    status: 'cancelled'
  };
}
/** What a list says about an event, and no more than that. */
const listed = (event: Fields, isSeriesGone = false): Fields =>
  isSeriesGone || event['status'] === 'cancelled'
    ? deletion(event, !isSeriesGone || told.formerDays === 'series')
    : event;

const reply = (body: Fields): Response =>
  Response.json(
    told.isLocal
      ? JSON.parse(JSON.stringify(body), (key, value: unknown) =>
          key === 'dateTime' && !Number.isNaN(Date.parse(value as string))
            ? iso(Date.parse(value as string) + TAIPEI).replace('Z', '+08:00')
            : value
        )
      : body
  );

function list(query: URLSearchParams): Response {
  const token = query.get('syncToken');
  if (token !== null && Number(token) < oldestToken)
    return new Response(null, { status: 410 });
  const page = Number(query.get('pageToken') ?? 0);
  if (page === 0) {
    const seen = Number(token ?? 0);
    // Milliseconds are ignored, and a whole day is one of the time zone that
    // the calendar has, by the reference of `list` and the guide to events.
    const [timeMin, timeMax] = ['timeMin', 'timeMax'].map(
      (bound) => Math.floor(Date.parse(query.get(bound) ?? '') / 1000) * 1000
    );
    const isInWindow = (event: Fields) => {
      const { from, to } = spanOf(event);
      const later =
        'date' in (event['start'] as Time) ? TAIPEI - told.timeZone : 0;
      return (
        token !== null || (to + later > timeMin! && from + later < timeMax!)
      );
    };
    const items = [...google].flatMap(([id, entry]) =>
      repeats(entry) > 0
        ? daysOf(id, entry)
            .filter((day) => day.revision > seen && isInWindow(day.event))
            .map(({ event }) =>
              listed(event, entry.fields['status'] === 'cancelled')
            )
        : entry.revision > seen && isInWindow(entry.fields)
          ? [listed(find(id)!.event)]
          : []
    );
    const gone =
      told.formerDays === 'nothing'
        ? []
        : [...formerDays.values()]
            .filter((day) => day.revision > seen)
            .map(formerDay);
    const isRemembered = (event: Fields) =>
      token !== null ||
      told.remembersDeletions ||
      event['status'] !== 'cancelled';
    pages = {
      items: told.order([...items, ...gone].filter(isRemembered)),
      token: String(revision)
    };
  }
  const next = page + told.pageSize;
  return reply({
    items: pages.items.slice(page, next),
    ...(next < pages.items.length
      ? { nextPageToken: String(next) }
      : { nextSyncToken: pages.token })
  });
}

/** `fetch`, for the reader and the writer of the worker. */
export async function answer(
  url: Parameters<typeof fetch>[0],
  init?: RequestInit
): Promise<Response> {
  const { pathname, searchParams } = new URL(url as string);
  const eventId = pathname.split('/events/')[1];
  const isRead = (init?.method ?? 'GET') === 'GET';
  const instead = isRead
    ? await told.meanwhile(
        eventId === undefined ? 'a list' : 'an event',
        eventId
      )
    : undefined;
  if (instead !== undefined) return instead;
  if (eventId === undefined) return list(searchParams);
  const id = decodeURIComponent(eventId);
  const found = find(id);
  if (found === undefined) {
    const day = told.keepsFormerDays ? formerDays.get(id) : undefined;
    return day === undefined
      ? new Response(null, { status: 404 })
      : reply({ ...formerDay(day), etag: `"r${day.revision}"` });
  }
  if (
    !told.remembersDeletions &&
    (google.get(id)?.fields['status'] === 'cancelled' || found.isSeriesGone)
  )
    return new Response(null, { status: 404 });
  if (isRead) return reply(found.event);
  if (new Headers(init?.headers).get('If-Match') !== found.event['etag'])
    return new Response(null, { status: 412 });
  // A field that is written as null is taken away.
  found.change(
    JSON.parse(init?.body as string, (_key, value: unknown) =>
      value === null ? undefined : value
    ) as Fields
  );
  return reply(find(id)!.event);
}

export const typeIn = (from: number, summary = GOOD_TITLE, id = BLOCK) =>
  save(id, { summary, ...timed(from) });
export const weekly = (count = 3): Fields => ({
  recurrence: [`RRULE:FREQ=WEEKLY;COUNT=${count}`]
});
export const mondays = (count: number): Fields => ({
  recurrence: [`RRULE:FREQ=WEEKLY;COUNT=${count};BYDAY=MO`]
});
export const onMondays = mondays(2);
export const once: Fields = { recurrence: undefined };
/** The rule of a series that has no more than so many days any longer. */
export const cutTo = ({ fields }: Entry, count: number): Fields => ({
  recurrence: [
    String(fields['recurrence']).replace(/COUNT=\d+/u, `COUNT=${count}`)
  ]
});
/**
 * "This and following events": the series ends, and another event starts, which
 * may repeat or not.
 */
export function changeFollowing(
  id: string,
  week: number,
  from: number,
  rest?: Fields
): void {
  const entry = google.get(id)!;
  const count = repeats(entry);
  const { event } = daysOf(id, entry)[week]!;
  const next = newId(`${id}_R${iso(from).replace(/[-:]|\.000Z/gu, '')}`);
  save(next, {
    ...entry.fields,
    status: 'confirmed',
    extendedProperties: event['extendedProperties'],
    ...timed(from),
    ...(rest ?? weekly(count - week))
  });
  save(id, cutTo(entry, week));
}

/** What staff see closed in Google, one line for each time. */
export const inGoogle = () =>
  [...google]
    .flatMap(([id, entry]) =>
      entry.fields['status'] === 'cancelled'
        ? []
        : repeats(entry) > 0
          ? daysOf(id, entry).map(({ event }) => event)
          : [entry.fields]
    )
    .filter((event) => event['status'] !== 'cancelled')
    .map(spanOf)
    .map(({ from, to }) => line(from, to))
    .sort();
