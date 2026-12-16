import { fromCalendarEventId, isCalendarEventId } from './calendar-event-id.js';
import {
  CALENDAR_ENTRY_SEPARATOR,
  parseRfc3339Timestamp
} from './calendar-sync.js';
import { SLOT_MINUTE_MARKS } from './schedule.js';
import { isUtcIsoTimestamp } from './timestamp.js';
import type { BookingKind } from './booking-transaction.js';

/**
 * Clinic Calendar projection allowlist and loop-prevention markers.
 *
 * Internal preproduction may carry the ADR-0002-approved appointment title
 * fields on its dedicated appointment test calendar. Other calendars remain
 * outside this projection. Forbidden clinical, identity-document and money
 * fields must never appear on the Calendar payload.
 */
export const CALENDAR_PROJECTION_SOURCE = 'clinic_db';

export const CALENDAR_LINK_PROPERTY = 'beauessenceLinkId';
export const CALENDAR_SOURCE_PROPERTY = 'beauessenceSource';
export const CALENDAR_PROJECTION_VERSION_PROPERTY =
  'beauessenceProjectionVersion';
export const CALENDAR_WRITE_CORRELATION_PROPERTY =
  'beauessenceWriteCorrelationId';
export const CALENDAR_STATUS_PROPERTY = 'beauessenceAppointmentStatus';

export const CALENDAR_ALLOWED_EVENT_KEYS = Object.freeze([
  'id',
  'summary',
  'description',
  'location',
  'colorId',
  'start',
  'end',
  'extendedProperties'
] as const);

export const CALENDAR_ALLOWED_OPERATIONAL_FIELDS = Object.freeze([
  'appointmentId',
  'bookingKind',
  'scheduledTime',
  'operationalStatus',
  'syntheticPatientCode',
  'syntheticDisplayName',
  'syntheticPhone',
  'serviceLabel',
  'clinicName',
  'location'
] as const);

export const CALENDAR_FORBIDDEN_PAYLOAD_KEYS = Object.freeze([
  'dateOfBirth',
  'dob',
  'birthDate',
  'nationality',
  'intakeNationality',
  'nationalId',
  'nationalID',
  'idNumber',
  'passport',
  'passportNumber',
  'diagnosis',
  'clinicalNotes',
  'medicalNotes',
  'medicalFreeText',
  'anesthesia',
  'anesthesiaDetails',
  'payment',
  'paymentAmount',
  'settlement',
  'settlementAmount',
  'fee',
  'price'
] as const);

export const CALENDAR_INBOUND_MUTABLE_FIELDS = Object.freeze([
  'startsAt',
  'endsAt',
  'operationalStatus'
] as const);

export type CalendarInboundMutableField =
  (typeof CALENDAR_INBOUND_MUTABLE_FIELDS)[number];

const BOOKING_KIND_LABEL: Readonly<Record<BookingKind, string>> = Object.freeze(
  {
    initial: '初診',
    follow_up: '回診'
  }
);

const OPERATIONAL_STATUS_PREFIX: Readonly<Record<string, string>> =
  Object.freeze({
    arrived: '✅到診',
    completed: '✅完成'
  });

export function clinicBookingKindLabel(bookingKind: string): string {
  if (bookingKind === 'initial' || bookingKind === 'follow_up')
    return BOOKING_KIND_LABEL[bookingKind];
  return '';
}

export function clinicProjectionVersion(input: {
  readonly appointmentId: string;
  readonly appointmentStatus: string;
  readonly startsAt: string;
}): string {
  return `${input.appointmentId}:${input.appointmentStatus}:${input.startsAt}`;
}

export function formatClinicCalendarSummary(input: {
  readonly clinicName: string;
  readonly bookingKind: string;
  readonly appointmentStatus: string;
}): string {
  const kindLabel = clinicBookingKindLabel(input.bookingKind);
  const base =
    kindLabel === ''
      ? input.clinicName.trim()
      : `${input.clinicName.trim()} ${kindLabel}`.trim();
  const prefix = OPERATIONAL_STATUS_PREFIX[input.appointmentStatus];
  if (prefix === undefined) return base;
  return `${prefix}${CALENDAR_ENTRY_SEPARATOR}${input.clinicName.trim()}${CALENDAR_ENTRY_SEPARATOR}${kindLabel}`;
}

function clinicServiceLabel(itemId: string | undefined): string {
  if (itemId === 'service_snoring') return '止鼾';
  if (itemId === 'service_aesthetic') return '醫美';
  return '';
}

/**
 * Format the owner-approved title fields for the dedicated appointment
 * calendar. Missing or malformed required identity fragments fail closed so
 * callers can preserve the existing minimal clinic summary.
 */
export function formatClinicAppointmentTitle(input: {
  readonly bookingKind: string;
  readonly itemId?: string;
  readonly name?: string;
  readonly phoneDigits?: string;
  readonly birthMonthDay?: string;
  readonly patientNote?: string;
}): string | undefined {
  const kindLabel = clinicBookingKindLabel(input.bookingKind);
  const name = input.name?.trim();
  const phoneDigits = input.phoneDigits;
  const monthDay = /^--(\d{2})-(\d{2})$/.exec(input.birthMonthDay ?? '');
  if (
    kindLabel === '' ||
    name === undefined ||
    name === '' ||
    phoneDigits === undefined ||
    !/^\d{8,20}$/.test(phoneDigits) ||
    monthDay === null
  )
    return undefined;

  const month = Number(monthDay[1]);
  const day = Number(monthDay[2]);
  const date = new Date(Date.UTC(2000, month - 1, day));
  if (
    date.getUTCFullYear() !== 2000 ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  )
    return undefined;

  const serviceAndKind = `${clinicServiceLabel(input.itemId)}${kindLabel}`;
  const note = (input.patientNote ?? '')
    .replace(/\r\n?|\n|\u2028|\u2029/gu, ' ')
    .trim();
  const base = `${serviceAndKind}/${name}${phoneDigits} ${monthDay[1]}${monthDay[2]}`;
  return note === '' ? base : `${base}/${note}`;
}

export interface ClinicCalendarEventBody {
  readonly id: string;
  readonly summary: string;
  readonly description: string;
  readonly location: string;
  readonly colorId: string;
  readonly start: {
    readonly dateTime: string;
    readonly timeZone: 'Asia/Taipei';
  };
  readonly end: {
    readonly dateTime: string;
    readonly timeZone: 'Asia/Taipei';
  };
  readonly extendedProperties: {
    readonly private: {
      readonly beauessenceLinkId: string;
      readonly beauessenceSource: typeof CALENDAR_PROJECTION_SOURCE;
      readonly beauessenceProjectionVersion: string;
      readonly beauessenceWriteCorrelationId: string;
      readonly beauessenceAppointmentStatus: string;
    };
  };
}

export function buildClinicCalendarEventBody(input: {
  readonly eventId: string;
  readonly appointmentId: string;
  readonly appointmentStatus: string;
  readonly bookingKind: string;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly colorId: string;
  readonly clinicName: string;
  readonly clinicAddress: string;
  readonly correlationId: string;
  readonly title?: string;
}): ClinicCalendarEventBody {
  const prefix = OPERATIONAL_STATUS_PREFIX[input.appointmentStatus];
  const summary =
    input.title === undefined
      ? formatClinicCalendarSummary({
          clinicName: input.clinicName,
          bookingKind: input.bookingKind,
          appointmentStatus: input.appointmentStatus
        })
      : prefix === undefined
        ? input.title
        : `${prefix}${CALENDAR_ENTRY_SEPARATOR}${input.title}`;
  return {
    id: input.eventId,
    summary,
    description: '',
    location: input.clinicAddress,
    colorId: input.colorId,
    start: { dateTime: input.startsAt, timeZone: 'Asia/Taipei' },
    end: { dateTime: input.endsAt, timeZone: 'Asia/Taipei' },
    extendedProperties: {
      private: {
        [CALENDAR_LINK_PROPERTY]: input.appointmentId,
        [CALENDAR_SOURCE_PROPERTY]: CALENDAR_PROJECTION_SOURCE,
        [CALENDAR_PROJECTION_VERSION_PROPERTY]: clinicProjectionVersion({
          appointmentId: input.appointmentId,
          appointmentStatus: input.appointmentStatus,
          startsAt: input.startsAt
        }),
        [CALENDAR_WRITE_CORRELATION_PROPERTY]: input.correlationId,
        [CALENDAR_STATUS_PROPERTY]: input.appointmentStatus
      }
    }
  };
}

function collectKeys(value: unknown, keys: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, keys);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  for (const [key, nested] of Object.entries(value)) {
    keys.add(key);
    collectKeys(nested, keys);
  }
}

export function calendarPayloadForbiddenKeys(
  payload: unknown
): readonly string[] {
  const keys = new Set<string>();
  collectKeys(payload, keys);
  return CALENDAR_FORBIDDEN_PAYLOAD_KEYS.filter((key) => keys.has(key));
}

export function calendarPayloadUsesAllowlistedEventKeys(
  payload: Readonly<Record<string, unknown>>
): boolean {
  const allowed = new Set<string>(CALENDAR_ALLOWED_EVENT_KEYS);
  return Object.keys(payload).every((key) => allowed.has(key));
}

export function assertClinicCalendarPayloadAllowlist(
  payload: Readonly<Record<string, unknown>>
): void {
  if (!calendarPayloadUsesAllowlistedEventKeys(payload)) {
    throw new Error(
      'Calendar payload contains a key outside the event allowlist.'
    );
  }
  const forbidden = calendarPayloadForbiddenKeys(payload);
  if (forbidden.length > 0) {
    throw new Error(
      `Calendar payload contains forbidden fields: ${forbidden.join(', ')}.`
    );
  }
}

export interface ExternalCalendarProjectionEvent {
  readonly id: string;
  readonly status?: string;
  readonly summary?: unknown;
  readonly start?: { readonly dateTime?: unknown; readonly date?: unknown };
  readonly end?: { readonly dateTime?: unknown; readonly date?: unknown };
  readonly extendedProperties?: {
    readonly private?: Readonly<Record<string, unknown>>;
  };
}

export function privateCalendarProperty(
  event: ExternalCalendarProjectionEvent,
  name: string
): string | undefined {
  const value = event.extendedProperties?.private?.[name];
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

export function extractCalendarEventRange(
  event: ExternalCalendarProjectionEvent
): { readonly startsAt: string; readonly endsAt: string } | undefined {
  const start = event.start?.dateTime;
  const end = event.end?.dateTime;
  if (typeof start !== 'string' || typeof end !== 'string') return undefined;
  const startMs = parseRfc3339Timestamp(start);
  const endMs = parseRfc3339Timestamp(end);
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs)
    return undefined;
  return {
    startsAt: new Date(startMs).toISOString(),
    endsAt: new Date(endMs).toISOString()
  };
}

export type CalendarLogicalEventKind = 'appointment' | 'follow_up_reminder';

export function calendarLogicalKeyKind(
  logicalKey: string
): CalendarLogicalEventKind | undefined {
  if (logicalKey.startsWith('calendar_followup_')) return 'follow_up_reminder';
  if (logicalKey.startsWith('calendar_')) return 'appointment';
  return undefined;
}

/**
 * A link or appointment id taken from Calendar data is used as a document id
 * downstream, so it must be a plain opaque id and never a reserved Firestore
 * id (`__name__`).
 */
export function isCalendarLinkId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[A-Za-z0-9_-]{1,128}$/.test(value) &&
    !/^__.*__$/.test(value)
  );
}

export function appointmentIdFromLogicalCalendarKey(
  logicalKey: string
): string | undefined {
  const id = logicalKey.startsWith('calendar_followup_')
    ? logicalKey.slice('calendar_followup_'.length)
    : logicalKey.startsWith('calendar_')
      ? logicalKey.slice('calendar_'.length)
      : undefined;
  return isCalendarLinkId(id) ? id : undefined;
}

/**
 * The event id is the identity proof when it decodes to an appointment: a
 * private link that names another appointment is ignored. Only an event id
 * that does not decode falls back to the (valid) private link, which then
 * names a legacy record, not a clinic appointment.
 */
export function resolveCalendarEventIdentity(
  event: ExternalCalendarProjectionEvent
): {
  readonly appointmentId?: string;
  readonly logicalKind?: CalendarLogicalEventKind;
  readonly linkId?: string;
} {
  const rawLink = privateCalendarProperty(event, CALENDAR_LINK_PROPERTY);
  const linkId = isCalendarLinkId(rawLink) ? rawLink : undefined;
  if (isCalendarEventId(event.id)) {
    try {
      const logicalKey = fromCalendarEventId(event.id);
      const logicalKind = calendarLogicalKeyKind(logicalKey);
      const appointmentId = appointmentIdFromLogicalCalendarKey(logicalKey);
      const link =
        appointmentId === undefined || linkId === appointmentId
          ? linkId
          : undefined;
      return {
        ...(appointmentId === undefined ? {} : { appointmentId }),
        ...(logicalKind === undefined ? {} : { logicalKind }),
        ...(link === undefined ? {} : { linkId: link })
      };
    } catch {
      return linkId === undefined ? {} : { linkId };
    }
  }
  return linkId === undefined ? {} : { linkId };
}

export function isSelfProjectedCalendarEcho(input: {
  readonly event: ExternalCalendarProjectionEvent;
  readonly appointmentId: string;
  readonly appointmentStatus: string;
  readonly startsAt: string;
}): boolean {
  const source = privateCalendarProperty(input.event, CALENDAR_SOURCE_PROPERTY);
  const version = privateCalendarProperty(
    input.event,
    CALENDAR_PROJECTION_VERSION_PROPERTY
  );
  const linkId = privateCalendarProperty(input.event, CALENDAR_LINK_PROPERTY);
  const status = privateCalendarProperty(input.event, CALENDAR_STATUS_PROPERTY);
  const range = extractCalendarEventRange(input.event);
  const expected = clinicProjectionVersion({
    appointmentId: input.appointmentId,
    appointmentStatus: input.appointmentStatus,
    startsAt: input.startsAt
  });
  // A deleted event may still carry the last projected markers and times; our
  // own deletes are judged against the live status by the inbound planner.
  return (
    input.event.status !== 'cancelled' &&
    source === CALENDAR_PROJECTION_SOURCE &&
    linkId === input.appointmentId &&
    version === expected &&
    status === input.appointmentStatus &&
    range?.startsAt === input.startsAt
  );
}

/**
 * A follow-up reminder links to its finished source visit, so there is no live
 * appointment to compare it with. The worker's private markers prove it is our
 * own projection (the event id already proved the reminder namespace).
 */
export function isSelfProjectedFollowUpReminder(input: {
  readonly event: ExternalCalendarProjectionEvent;
  readonly sourceAppointmentId: string;
}): boolean {
  return (
    input.event.status !== 'cancelled' &&
    privateCalendarProperty(input.event, CALENDAR_SOURCE_PROPERTY) ===
      CALENDAR_PROJECTION_SOURCE &&
    privateCalendarProperty(input.event, CALENDAR_LINK_PROPERTY) ===
      input.sourceAppointmentId
  );
}

function taipeiMinute(iso: string): number {
  return new Date(Date.parse(iso) + 8 * 60 * 60 * 1000).getUTCMinutes();
}

export function isOnBookingKindGrid(
  startsAt: string,
  bookingKind: BookingKind
): boolean {
  if (!isUtcIsoTimestamp(startsAt)) return false;
  return SLOT_MINUTE_MARKS[bookingKind].includes(taipeiMinute(startsAt));
}

export function inboundFieldAllowlist(changed: readonly string[]): {
  readonly allowed: readonly CalendarInboundMutableField[];
  readonly ignored: readonly string[];
} {
  const allowed: CalendarInboundMutableField[] = [];
  const ignored: string[] = [];
  for (const field of changed) {
    if (
      (CALENDAR_INBOUND_MUTABLE_FIELDS as readonly string[]).includes(field)
    ) {
      allowed.push(field as CalendarInboundMutableField);
    } else ignored.push(field);
  }
  return { allowed, ignored };
}
