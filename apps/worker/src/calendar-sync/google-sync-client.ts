import { OpaqueIdentifierSchema } from '@beauessence/contracts';
import {
  CALENDAR_LINK_PROPERTY,
  isCalendarLinkId,
  privateCalendarProperty
} from '@beauessence/domain';

import { isCalendarUsageLimitBody } from '../google-calendar.js';
import { sameEvent, type ReconcileEvent } from './calendar-pilot-reconciler.js';
import { deletionEtag } from './deletion-etag.js';
import {
  CalendarSyncTokenExpiredError,
  type CalendarEventPage,
  type CalendarEventReader,
  type CalendarListRequest,
  type ExternalCalendarEvent
} from './sync-engine.js';

const API_BASE = 'https://www.googleapis.com/calendar/v3';
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_SYNC_EVENTS_PER_PAGE = 100;

type FetchLike = typeof fetch;

export class GoogleCalendarSyncError extends Error {
  public readonly name = 'GoogleCalendarSyncError';

  public constructor(
    message: string,
    public readonly status: number,
    public readonly retryable: boolean,
    /** A 429, or a 403 whose reason is a usage limit rather than a right. */
    public readonly usageLimited = false
  ) {
    super(message);
  }
}

function retryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

/**
 * Google answered the request with a definite refusal, so nothing was written.
 * A timeout, a server error or an unreadable success is not one, and neither
 * is a usage limit: Google does not document that it leaves no effect.
 */
export function isRefusedCalendarRequest(error: unknown): boolean {
  return (
    error instanceof GoogleCalendarSyncError &&
    error.status >= 400 &&
    error.status < 500 &&
    !error.retryable &&
    !error.usageLimited
  );
}

/**
 * The error for a reply that is not a success. Google asks for the same
 * backoff whether a usage limit comes as 403 or 429. Only the reason is read
 * from the body; nothing of it is kept.
 * https://developers.google.com/workspace/calendar/api/guides/errors
 */
async function failedRequest(
  action: 'list' | 'get' | 'write',
  response: Response
): Promise<GoogleCalendarSyncError> {
  const { status } = response;
  const usageLimited =
    status === 429 ||
    (status === 403 &&
      isCalendarUsageLimitBody(await response.text().catch(() => '')));
  return new GoogleCalendarSyncError(
    `Google Calendar ${action} failed (${status}).`,
    status,
    retryableStatus(status),
    usageLimited
  );
}

function dateTimeOrDate(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return undefined;
  const fields = value as Record<string, unknown>;
  return fields['dateTime'] ?? fields['date'];
}

function safeEvent(value: unknown): ExternalCalendarEvent | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw['id'] !== 'string' ||
    raw['id'].trim() === '' ||
    typeof raw['status'] !== 'string' ||
    !['confirmed', 'tentative', 'cancelled'].includes(raw['status'])
  )
    return undefined;
  const etag =
    typeof raw['etag'] === 'string' && raw['etag'].trim() !== ''
      ? raw['etag']
      : raw['status'] === 'cancelled'
        ? deletionEtag(raw['id'])
        : undefined;
  if (etag === undefined) return undefined;

  const status = raw['status'] as ExternalCalendarEvent['status'];
  const start =
    typeof raw['start'] === 'object' && raw['start'] !== null
      ? (raw['start'] as ExternalCalendarEvent['start'])
      : undefined;
  const end =
    typeof raw['end'] === 'object' && raw['end'] !== null
      ? (raw['end'] as ExternalCalendarEvent['end'])
      : undefined;
  const extendedProperties =
    typeof raw['extendedProperties'] === 'object' &&
    raw['extendedProperties'] !== null
      ? (raw[
          'extendedProperties'
        ] as ExternalCalendarEvent['extendedProperties'])
      : undefined;
  const seriesId = raw['recurringEventId'];
  const seriesStart = raw['originalStartTime'];
  return {
    id: raw['id'],
    etag,
    status,
    ...(Array.isArray(raw['recurrence']) && raw['recurrence'].length > 0
      ? { repeats: true as const }
      : {}),
    ...(typeof seriesId === 'string' && seriesId.trim() !== ''
      ? { recurringEventId: seriesId }
      : {}),
    ...(typeof seriesStart === 'object' && seriesStart !== null
      ? {
          originalStartTime: seriesStart
        }
      : {}),
    ...(raw['summary'] === undefined ? {} : { summary: raw['summary'] }),
    ...(raw['transparency'] === undefined
      ? {}
      : { transparency: raw['transparency'] }),
    ...(start === undefined ? {} : { start }),
    ...(end === undefined ? {} : { end }),
    ...(extendedProperties === undefined ? {} : { extendedProperties })
  };
}

/**
 * One event this code cannot read must not fail the whole page. It becomes an
 * event with no valid link or etag, which the reconciliation adapter treats as
 * an incomplete inventory, so the link is recorded as a conflict.
 */
function parseReconcileEvent(
  value: unknown,
  linkId: string,
  requireLink: boolean,
  releasedMarker?: string
): ReconcileEvent {
  try {
    return readReconcileEvent(value, linkId, requireLink, releasedMarker);
  } catch {
    const id =
      typeof value === 'object' && value !== null
        ? (value as Record<string, unknown>)['id']
        : undefined;
    return {
      id: typeof id === 'string' ? id : '',
      etag: '',
      linkId: '',
      status: 'confirmed'
    };
  }
}

function readReconcileEvent(
  value: unknown,
  linkId: string,
  requireLink: boolean,
  releasedMarker?: string
): ReconcileEvent {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('Calendar reconciliation event is invalid.');
  const event = value as Record<string, unknown>;
  const extended = event['extendedProperties'];
  if (
    extended !== undefined &&
    (typeof extended !== 'object' ||
      extended === null ||
      Array.isArray(extended))
  )
    throw new Error('Calendar reconciliation event identity is invalid.');
  const privateFields =
    typeof extended === 'object' && extended !== null
      ? (extended as Record<string, unknown>)['private']
      : undefined;
  if (
    privateFields !== undefined &&
    (typeof privateFields !== 'object' ||
      privateFields === null ||
      Array.isArray(privateFields))
  )
    throw new Error('Calendar reconciliation event identity is invalid.');
  const marker =
    typeof privateFields === 'object' && privateFields !== null
      ? (privateFields as Record<string, unknown>)['beauessenceLinkId']
      : undefined;
  const storedLink = marker === releasedMarker ? undefined : marker;
  if (
    typeof event['id'] !== 'string' ||
    event['id'] === '' ||
    typeof event['etag'] !== 'string' ||
    !/^"[\x21\x23-\x7e]*"$/u.test(event['etag']) ||
    (event['status'] !== 'confirmed' && event['status'] !== 'cancelled') ||
    (requireLink
      ? storedLink !== linkId
      : storedLink !== undefined && storedLink !== linkId)
  )
    throw new Error('Calendar reconciliation event identity is invalid.');
  const creator = event['creator'];
  const organizer = event['organizer'];
  const creatorEmail =
    typeof creator === 'object' && creator !== null
      ? (creator as Record<string, unknown>)['email']
      : undefined;
  const organizerEmail =
    typeof organizer === 'object' && organizer !== null
      ? (organizer as Record<string, unknown>)['email']
      : undefined;
  const proof = {
    ...(typeof storedLink === 'string' ? { linkMarker: storedLink } : {}),
    ...(typeof creatorEmail === 'string' ? { creatorEmail } : {}),
    ...(typeof organizerEmail === 'string' ? { organizerEmail } : {})
  };
  if (event['status'] === 'cancelled')
    return {
      id: event['id'],
      etag: event['etag'],
      linkId,
      status: 'cancelled',
      ...proof
    };
  const start = event['start'];
  const end = event['end'];
  // An all-day event carries only a date; keep it as the time text.
  const startsAt = dateTimeOrDate(start);
  const endsAt = dateTimeOrDate(end);
  if (
    typeof event['summary'] !== 'string' ||
    typeof startsAt !== 'string' ||
    typeof endsAt !== 'string'
  )
    throw new Error('Calendar reconciliation event fields are invalid.');
  return {
    id: event['id'],
    etag: event['etag'],
    linkId,
    status: 'confirmed',
    title: event['summary'],
    startsAt,
    endsAt,
    // Google leaves out the default; an absent field is busy.
    transparency:
      event['transparency'] === 'transparent' ? 'transparent' : 'opaque',
    ...proof
  };
}

async function responseJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.trim() === '') return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new GoogleCalendarSyncError(
      'Google Calendar returned an invalid response.',
      response.status,
      retryableStatus(response.status)
    );
  }
}

async function assertConfirmedEventResponse(response: Response): Promise<void> {
  const raw = await responseJson(response);
  if (
    typeof raw !== 'object' ||
    raw === null ||
    Array.isArray(raw) ||
    !Object.hasOwn(raw, 'status')
  ) {
    return;
  }
  const status = (raw as Record<string, unknown>)['status'];
  if (status !== 'confirmed') {
    throw new GoogleCalendarSyncError(
      'Google Calendar event did not confirm active status.',
      response.status,
      false
    );
  }
}

export class GoogleCalendarEventReader implements CalendarEventReader {
  public constructor(
    private readonly calendarId: string,
    private readonly getAccessToken: () => Promise<string>,
    private readonly fetchImpl: FetchLike = fetch
  ) {}

  public async listEvents(
    request: CalendarListRequest
  ): Promise<CalendarEventPage> {
    const url = new URL(
      `${API_BASE}/calendars/${encodeURIComponent(this.calendarId)}/events`
    );
    url.searchParams.set('singleEvents', 'true');
    url.searchParams.set('showDeleted', 'true');
    url.searchParams.set('maxResults', String(MAX_SYNC_EVENTS_PER_PAGE));
    if (request.syncToken !== undefined)
      url.searchParams.set('syncToken', request.syncToken);
    else {
      if (request.timeMin !== undefined)
        url.searchParams.set('timeMin', request.timeMin);
      if (request.timeMax !== undefined)
        url.searchParams.set('timeMax', request.timeMax);
    }
    if (request.pageToken !== undefined)
      url.searchParams.set('pageToken', request.pageToken);

    const token = await this.getAccessToken();
    const response = await this.fetchImpl(url.toString(), {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS)
    });
    if (response.status === 410)
      throw new CalendarSyncTokenExpiredError(
        'Google Calendar sync token expired.'
      );
    if (!response.ok) throw await failedRequest('list', response);

    const raw = await responseJson(response);
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
      throw new GoogleCalendarSyncError(
        'Google Calendar returned an invalid response.',
        response.status,
        false
      );
    const body = raw as Record<string, unknown>;
    const invalidToken = ['nextPageToken', 'nextSyncToken'].some((field) => {
      const value = body[field];
      return (
        Object.hasOwn(body, field) &&
        (typeof value !== 'string' || value.trim() === '')
      );
    });
    if (
      invalidToken ||
      (Object.hasOwn(body, 'items') && !Array.isArray(body['items'])) ||
      (Array.isArray(body['items']) &&
        body['items'].length > MAX_SYNC_EVENTS_PER_PAGE)
    )
      throw new GoogleCalendarSyncError(
        'Google Calendar returned an invalid response.',
        response.status,
        false
      );
    const events: ExternalCalendarEvent[] = [];
    let malformedEvents = 0;
    for (const item of (body['items'] ?? []) as unknown[]) {
      const event = safeEvent(item);
      if (event === undefined) malformedEvents += 1;
      else events.push(event);
    }
    const nextPageToken =
      typeof body['nextPageToken'] === 'string'
        ? body['nextPageToken']
        : undefined;
    const nextSyncToken =
      typeof body['nextSyncToken'] === 'string'
        ? body['nextSyncToken']
        : undefined;
    return {
      events,
      // An event without a usable id or status, or a live one without an etag,
      // is counted, not fatal:
      // failing the page would replay it and block every later change.
      ...(malformedEvents === 0 ? {} : { malformedEvents }),
      ...(nextPageToken === undefined ? {} : { nextPageToken }),
      ...(nextSyncToken === undefined ? {} : { nextSyncToken })
    };
  }

  public async listReconciliationEvents(
    linkId: string,
    pageToken?: string
  ): Promise<{
    readonly events: readonly ReconcileEvent[];
    readonly nextPageToken?: string;
  }> {
    OpaqueIdentifierSchema.parse(linkId);
    if (pageToken !== undefined && pageToken.trim() === '')
      throw new Error('Calendar reconciliation page token is invalid.');
    const url = new URL(
      `${API_BASE}/calendars/${encodeURIComponent(this.calendarId)}/events`
    );
    url.searchParams.set('singleEvents', 'true');
    url.searchParams.set('showDeleted', 'true');
    url.searchParams.set('maxResults', '100');
    url.searchParams.set(
      'privateExtendedProperty',
      `beauessenceLinkId=${linkId}`
    );
    if (pageToken !== undefined) url.searchParams.set('pageToken', pageToken);
    const token = await this.getAccessToken();
    const response = await this.fetchImpl(url.toString(), {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS)
    });
    if (!response.ok) throw await failedRequest('list', response);
    const raw = await responseJson(response);
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
      throw new Error('Calendar reconciliation inventory is invalid.');
    const body = raw as Record<string, unknown>;
    const next = body['nextPageToken'];
    if (
      (next !== undefined &&
        (typeof next !== 'string' || next.trim() === '')) ||
      (body['items'] !== undefined && !Array.isArray(body['items']))
    )
      throw new Error('Calendar reconciliation inventory is invalid.');
    const events = ((body['items'] ?? []) as unknown[]).map((item) =>
      parseReconcileEvent(item, linkId, true)
    );
    return {
      events,
      ...(typeof next === 'string' ? { nextPageToken: next } : {})
    };
  }

  public async listWholeCalendarInventory(
    maxItems: number,
    pageToken?: string
  ): Promise<{
    readonly events: readonly {
      readonly id: string;
      readonly linkId?: string;
      readonly recurring: boolean;
    }[];
    readonly nextPageToken?: string;
  }> {
    if (
      !Number.isSafeInteger(maxItems) ||
      maxItems < 1 ||
      maxItems > 100 ||
      (pageToken !== undefined && pageToken.trim() === '')
    )
      throw new Error('Calendar reconciliation inventory bounds are invalid.');
    const url = new URL(
      `${API_BASE}/calendars/${encodeURIComponent(this.calendarId)}/events`
    );
    url.searchParams.set('singleEvents', 'false');
    url.searchParams.set('showDeleted', 'true');
    url.searchParams.set('maxResults', String(maxItems));
    if (pageToken !== undefined) url.searchParams.set('pageToken', pageToken);
    const token = await this.getAccessToken();
    const response = await this.fetchImpl(url.toString(), {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS)
    });
    if (!response.ok) throw await failedRequest('list', response);
    const raw = await responseJson(response);
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
      throw new Error('Calendar reconciliation inventory is invalid.');
    const body = raw as Record<string, unknown>;
    const next = body['nextPageToken'];
    if (
      (next !== undefined &&
        (typeof next !== 'string' || next.trim() === '')) ||
      (body['items'] !== undefined && !Array.isArray(body['items']))
    )
      throw new Error('Calendar reconciliation inventory is invalid.');
    const items = (body['items'] ?? []) as unknown[];
    if (items.length > maxItems)
      throw new Error('Calendar reconciliation inventory exceeded its bound.');
    const events = items.map((item) => {
      if (typeof item !== 'object' || item === null || Array.isArray(item))
        throw new Error('Calendar reconciliation inventory event is invalid.');
      const event = item as Record<string, unknown>;
      if (typeof event['id'] !== 'string' || event['id'].trim() === '')
        throw new Error('Calendar reconciliation inventory event is invalid.');
      const extended = event['extendedProperties'];
      const privateFields =
        typeof extended === 'object' && extended !== null
          ? (extended as Record<string, unknown>)['private']
          : undefined;
      const link =
        typeof privateFields === 'object' &&
        privateFields !== null &&
        !Array.isArray(privateFields)
          ? (privateFields as Record<string, unknown>)['beauessenceLinkId']
          : undefined;
      // An unreadable link or marker block on one event is not a page error:
      // the empty link never matches a record, so the scan records a conflict.
      const unreadable =
        (extended !== undefined &&
          (typeof extended !== 'object' ||
            extended === null ||
            Array.isArray(extended))) ||
        (privateFields !== undefined &&
          (typeof privateFields !== 'object' ||
            privateFields === null ||
            Array.isArray(privateFields))) ||
        (link !== undefined && !OpaqueIdentifierSchema.safeParse(link).success);
      return {
        id: event['id'],
        recurring:
          event['recurrence'] !== undefined ||
          event['recurringEventId'] !== undefined,
        ...(unreadable
          ? { linkId: '' }
          : typeof link === 'string'
            ? { linkId: link }
            : {})
      };
    });
    return {
      events,
      ...(typeof next === 'string' ? { nextPageToken: next } : {})
    };
  }

  /**
   * The list guarantees only the id of a deleted event, but reading one event
   * returns it deleted as well:
   * https://developers.google.com/workspace/calendar/api/v3/reference/events
   * A refusal of this event would come back every time, so it counts as no
   * version. A 401 is about our credential, and every event would get it.
   */
  public async getDeletedEventVersion(
    eventId: string
  ): Promise<string | undefined> {
    const event = ((await this.getEvent(eventId).catch((error: unknown) => {
      if (
        isRefusedCalendarRequest(error) &&
        (error as GoogleCalendarSyncError).status !== 401
      )
        return undefined;
      throw error;
    })) ?? {}) as Record<string, unknown>;
    // The version of an event that is back names something else.
    return event['status'] === 'cancelled' &&
      typeof event['etag'] === 'string' &&
      event['etag'].trim() !== ''
      ? event['etag']
      : undefined;
  }

  /**
   * The same refusals as above say nothing about whether the event is there, so
   * they are no deletion.
   */
  public async readEvent(
    eventId: string
  ): Promise<ExternalCalendarEvent | 'not_found' | 'unreadable'> {
    let raw: unknown;
    try {
      raw = await this.getEvent(eventId);
    } catch (error) {
      if (
        isRefusedCalendarRequest(error) &&
        (error as GoogleCalendarSyncError).status !== 401
      )
        return 'unreadable';
      throw error;
    }
    if (raw === undefined) return 'not_found';
    const event = safeEvent(raw);
    return event?.id === eventId ? event : 'unreadable';
  }

  /** The event as Google returns it; undefined when Google does not know it. */
  private async getEvent(eventId: string): Promise<unknown> {
    const token = await this.getAccessToken();
    const response = await this.fetchImpl(
      `${API_BASE}/calendars/${encodeURIComponent(this.calendarId)}/events/${encodeURIComponent(eventId)}`,
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS)
      }
    );
    if (response.status === 404 || response.status === 410) return undefined;
    if (!response.ok) throw await failedRequest('get', response);
    return responseJson(response);
  }

  /**
   * The event the mirror names, with or without a marker. The marker of a
   * record that is gone (`isReleasedLink`) counts as none; one that names
   * another record makes the event unreadable.
   */
  public async getReconciliationOriginal(
    eventId: string,
    linkId: string,
    isReleasedLink: (linkId: string) => Promise<boolean>
  ): Promise<ReconcileEvent | undefined> {
    OpaqueIdentifierSchema.parse(linkId);
    if (eventId.trim() === '')
      throw new Error('Calendar original event ID is invalid.');
    const raw = await this.getEvent(eventId);
    if (raw === undefined) return undefined;
    const marker = privateCalendarProperty(
      (raw ?? {}) as ExternalCalendarEvent,
      CALENDAR_LINK_PROPERTY
    );
    const event = parseReconcileEvent(
      raw,
      linkId,
      false,
      isCalendarLinkId(marker) &&
        marker !== linkId &&
        (await isReleasedLink(marker))
        ? marker
        : undefined
    );
    if (event.id !== eventId)
      throw new Error('Calendar original event ID changed.');
    return event;
  }
}

interface CalendarWriteEventBase {
  readonly eventId: string;
  readonly title: string;
  readonly linkId: string;
  /** Written on every request; absent means `opaque` (busy). */
  readonly transparency?: 'opaque' | 'transparent';
}

export type CalendarWriteEvent = CalendarWriteEventBase &
  (
    | {
        readonly allDay?: false;
        readonly startsAt: string;
        readonly endsAt: string;
      }
    | {
        readonly allDay: true;
        readonly startDate: string;
        readonly endDate: string;
      }
  );

/** What Google holds under an event id at this moment. */
export interface StoredCalendarEvent {
  readonly etag: string;
  readonly deleted: boolean;
  /** The clinic record our private marker names; absent without a marker. */
  readonly linkId?: string;
}

function storedEvent(record: Record<string, unknown>): StoredCalendarEvent {
  const extended = record['extendedProperties'];
  const privateProperties =
    typeof extended === 'object' && extended !== null
      ? (extended as Record<string, unknown>)['private']
      : undefined;
  const marker =
    typeof privateProperties === 'object' && privateProperties !== null
      ? (privateProperties as Record<string, unknown>)[CALENDAR_LINK_PROPERTY]
      : undefined;
  return {
    // `find` admits only a record with a string etag.
    etag: record['etag'] as string,
    deleted: record['status'] === 'cancelled',
    ...(isCalendarLinkId(marker) ? { linkId: marker } : {})
  };
}

export class GoogleCalendarEventWriter {
  public constructor(
    private readonly calendarId: string,
    private readonly getAccessToken: () => Promise<string>,
    private readonly fetchImpl: FetchLike = fetch
  ) {}

  private async request(
    path: string,
    init: RequestInit,
    idempotentStatuses: ReadonlySet<number> = new Set()
  ): Promise<Response> {
    const token = await this.getAccessToken();
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${token}`);
    if (init.body !== undefined)
      headers.set('Content-Type', 'application/json');
    // Left out, Google mails guests who do not use Google Calendar.
    // https://developers.google.com/workspace/calendar/api/v3/reference/events/insert
    const query = init.method === 'GET' ? '' : '?sendUpdates=none';
    const response = await this.fetchImpl(
      `${API_BASE}/calendars/${encodeURIComponent(this.calendarId)}${path}${query}`,
      {
        ...init,
        headers,
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS)
      }
    );
    if (!response.ok && !idempotentStatuses.has(response.status))
      throw await failedRequest('write', response);
    return response;
  }

  public async upsert(event: CalendarWriteEvent): Promise<void> {
    if (await this.insert(event)) return;
    const { etag } = this.owned(
      storedEvent(await this.findExisting(event.eventId)),
      event.linkId
    );
    await this.update(event, etag, true);
  }

  /**
   * Writes an event back under its own id, whatever marker it carries: one
   * typed by hand never had a marker, and one adopted again has the old one.
   * `mayWrite` judges what Google holds now; false leaves the event alone.
   *
   * Read before adding: one day of a repeating event has an id outside the
   * rule Google documents for a new event, so only an event that Google no
   * longer knows is added.
   */
  public async restore(
    event: CalendarWriteEvent,
    mayWrite: (stored: StoredCalendarEvent) => Promise<boolean>
  ): Promise<boolean> {
    let found = await this.find(event.eventId);
    if (found === undefined) {
      if (await this.insert(event)) return true;
      // Added by somebody else since the read.
      found = await this.findExisting(event.eventId);
    }
    // An attempt whose answer never arrived already wrote it: ours, and not a
    // change somebody else made.
    if (sameEvent(parseReconcileEvent(found, event.linkId, true), event))
      return true;
    const stored = storedEvent(found);
    if (!(await mayWrite(stored))) return false;
    await this.update(event, stored.etag, true);
    return true;
  }

  /** False when Google already knows the event id, deleted events included. */
  private async insert(event: CalendarWriteEvent): Promise<boolean> {
    const inserted = await this.request(
      '/events',
      { method: 'POST', body: this.insertBody(event) },
      new Set([409])
    );
    if (inserted.status === 409) return false;
    await assertConfirmedEventResponse(inserted);
    return true;
  }

  public async update(
    event: CalendarWriteEvent,
    expectedEtag: string,
    restore = false
  ): Promise<void> {
    if (!/^"[\x21\x23-\x7e]*"$/u.test(expectedEtag))
      throw new Error('Calendar event version is unavailable.');
    const updated = await this.request(
      `/events/${encodeURIComponent(event.eventId)}`,
      {
        method: 'PATCH',
        body: this.patchBody(event, restore),
        headers: { 'If-Match': expectedEtag }
      }
    );
    if (restore) {
      await assertConfirmedEventResponse(updated);
    }
  }

  private mutationBody(event: CalendarWriteEvent) {
    return {
      summary: event.title,
      transparency: event.transparency ?? 'opaque',
      start:
        event.allDay === true
          ? { date: event.startDate }
          : { dateTime: event.startsAt, timeZone: 'Asia/Taipei' },
      end:
        event.allDay === true
          ? { date: event.endDate }
          : { dateTime: event.endsAt, timeZone: 'Asia/Taipei' },
      extendedProperties: {
        private: { beauessenceLinkId: event.linkId }
      }
    };
  }

  private insertBody(event: CalendarWriteEvent): string {
    return JSON.stringify({ id: event.eventId, ...this.mutationBody(event) });
  }

  /**
   * PATCH merges into the stored event, so the other time form is cleared
   * with null: an event staff turned all-day would otherwise keep its `date`
   * next to our `dateTime`.
   */
  private patchBody(event: CalendarWriteEvent, restore: boolean): string {
    const body = this.mutationBody(event);
    const cleared =
      event.allDay === true
        ? { dateTime: null, timeZone: null }
        : { date: null };
    return JSON.stringify({
      ...body,
      start: { ...body.start, ...cleared },
      end: { ...body.end, ...cleared },
      ...(restore ? { status: 'confirmed' } : {})
    });
  }

  /** The event as Google returns it; undefined when Google does not know it. */
  private async find(
    eventId: string
  ): Promise<Record<string, unknown> | undefined> {
    const response = await this.request(
      `/events/${encodeURIComponent(eventId)}`,
      { method: 'GET' },
      new Set([404, 410])
    );
    if (response.status === 404 || response.status === 410) return undefined;
    const data: unknown = await response.json();
    if (typeof data !== 'object' || data === null)
      throw new Error('Calendar event version is unavailable.');
    const record = data as Record<string, unknown>;
    if (
      record['id'] !== eventId ||
      typeof record['etag'] !== 'string' ||
      !/^"[\x21\x23-\x7e]*"$/u.test(record['etag'])
    )
      throw new Error('Calendar event identity or version is unavailable.');
    return record;
  }

  private async findExisting(
    eventId: string
  ): Promise<Record<string, unknown>> {
    const found = await this.find(eventId);
    if (found === undefined)
      throw new GoogleCalendarSyncError(
        'Google Calendar event is missing.',
        404,
        false
      );
    return found;
  }

  private owned(
    stored: StoredCalendarEvent,
    linkId: string
  ): StoredCalendarEvent {
    if (stored.linkId !== linkId)
      throw new Error('Calendar event identity or version is unavailable.');
    return stored;
  }

  public async remove(eventId: string, linkId: string): Promise<void> {
    const found = await this.find(eventId);
    if (found === undefined) return;
    await this.removeWithEtag(
      eventId,
      this.owned(storedEvent(found), linkId).etag
    );
  }

  public async removeWithEtag(eventId: string, etag: string): Promise<void> {
    if (!/^"[\x21\x23-\x7e]*"$/u.test(etag))
      throw new Error('Calendar event version is unavailable.');
    await this.request(
      `/events/${encodeURIComponent(eventId)}`,
      { method: 'DELETE', headers: { 'If-Match': etag } },
      new Set([404, 410])
    );
  }

  /**
   * Dedicated synthetic calendars have no dry-run write API. The activation
   * preflight therefore creates and immediately removes a deterministic event
   * in the year 2000, outside the synchronization window.
   */
  public async verifyWriteAccess(probeId: string): Promise<void> {
    const eventId = `calpilotpreflight${probeId}`;
    const linkId = `preflight_${probeId}`;
    await this.upsert({
      eventId,
      title: '[忙碌] 其他',
      startsAt: '2000-01-01T00:00:00.000Z',
      endsAt: '2000-01-01T00:01:00.000Z',
      linkId
    });
    await this.remove(eventId, linkId);
  }
}

export interface GoogleWatchChannel {
  readonly channelId: string;
  readonly resourceId: string;
  readonly expirationMs: number;
}

/**
 * Unwired. Calendar-pilot runtime must not construct this client. Product
 * direction is CAL-SYNC-DIR-2026-09-11; production D-009/D-016 stay pending.
 */
export class GoogleCalendarWatchClient {
  public constructor(
    private readonly calendarId: string,
    private readonly getAccessToken: () => Promise<string>,
    private readonly fetchImpl: FetchLike = fetch
  ) {}

  public async watch(input: {
    readonly channelId: string;
    readonly address: string;
    readonly token: string;
    readonly expirationMs: number;
  }): Promise<GoogleWatchChannel> {
    const token = await this.getAccessToken();
    const url = `${API_BASE}/calendars/${encodeURIComponent(this.calendarId)}/events/watch`;
    const response = await this.fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        id: input.channelId,
        type: 'web_hook',
        address: input.address,
        token: input.token,
        expiration: input.expirationMs
      }),
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS)
    });
    if (!response.ok)
      throw new GoogleCalendarSyncError(
        `Google Calendar watch failed (${response.status}).`,
        response.status,
        retryableStatus(response.status)
      );
    const raw = await responseJson(response);
    if (typeof raw !== 'object' || raw === null)
      throw new GoogleCalendarSyncError(
        'Google Calendar returned an invalid response.',
        response.status,
        false
      );
    const body = raw as Record<string, unknown>;
    if (
      typeof body['id'] !== 'string' ||
      body['id'].trim() === '' ||
      typeof body['resourceId'] !== 'string' ||
      body['resourceId'].trim() === ''
    ) {
      throw new GoogleCalendarSyncError(
        'Google Calendar returned an invalid watch channel.',
        response.status,
        false
      );
    }
    const expiration =
      typeof body['expiration'] === 'string'
        ? Number(body['expiration'])
        : typeof body['expiration'] === 'number'
          ? body['expiration']
          : Number.NaN;
    if (!Number.isFinite(expiration))
      throw new GoogleCalendarSyncError(
        'Google Calendar returned an invalid watch channel.',
        response.status,
        false
      );
    return {
      channelId: body['id'],
      resourceId: body['resourceId'],
      expirationMs: expiration
    };
  }

  public async stop(input: {
    readonly channelId: string;
    readonly resourceId: string;
  }): Promise<void> {
    const token = await this.getAccessToken();
    const response = await this.fetchImpl(`${API_BASE}/channels/stop`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        id: input.channelId,
        resourceId: input.resourceId
      }),
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS)
    });
    if (!response.ok && response.status !== 404)
      throw new GoogleCalendarSyncError(
        `Google Calendar channel stop failed (${response.status}).`,
        response.status,
        retryableStatus(response.status)
      );
  }
}
