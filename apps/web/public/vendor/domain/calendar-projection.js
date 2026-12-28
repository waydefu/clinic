import { fromCalendarEventId, isCalendarEventId } from './calendar-event-id.js';
import { CALENDAR_ENTRY_SEPARATOR, parseRfc3339Timestamp } from './calendar-sync.js';
import { isValidLocalDate, SLOT_MINUTE_MARKS } from './schedule.js';
import { isUtcIsoTimestamp } from './timestamp.js';
import { SERVICE_LABELS } from './business-delivery-export.js';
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
export const CALENDAR_PROJECTION_VERSION_PROPERTY = 'beauessenceProjectionVersion';
export const CALENDAR_WRITE_CORRELATION_PROPERTY = 'beauessenceWriteCorrelationId';
export const CALENDAR_STATUS_PROPERTY = 'beauessenceAppointmentStatus';
/**
 * Marks an event that is not an appointment itself. A reschedule leaves a free
 * "改期" event at the original time; it carries this role and never
 * `CALENDAR_LINK_PROPERTY`, so a sync can never read it as the booking.
 */
export const CALENDAR_ROLE_PROPERTY = 'beauessenceRole';
export const CALENDAR_ROLE_HISTORY = 'history';
/**
 * Statuses whose event stays on the calendar but no longer blocks time
 * (CALENDAR-KEEP-EVENTS-2026-12-15). The outbox worker writes them as free
 * events with a status title; the inbound planner treats every later edit or
 * delete of them as ours, never as a candidate.
 */
export const FREE_PROJECTED_STATUSES = [
    'cancelled',
    'no_show'
];
export function calendarTransparencyForStatus(appointmentStatus) {
    // A follow-up reminder is free too: nothing is booked yet. It stays out of
    // the list above, which also means "this booking has ended".
    return FREE_PROJECTED_STATUSES.includes(appointmentStatus) ||
        appointmentStatus === 'follow_up_required'
        ? 'transparent'
        : 'opaque';
}
export const CALENDAR_ALLOWED_EVENT_KEYS = Object.freeze([
    'id',
    'summary',
    'description',
    'location',
    'colorId',
    'transparency',
    'start',
    'end',
    'extendedProperties',
    'attendees',
    'visibility'
]);
/**
 * Every event we write is for those who may see the calendar, and nobody else:
 * no guests, and never public by itself. Always explicit, because an update
 * leaves what it does not name.
 */
const FOR_THE_CALENDAR_ONLY = Object.freeze({
    attendees: Object.freeze([]),
    visibility: 'default'
});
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
]);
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
]);
export const CALENDAR_INBOUND_MUTABLE_FIELDS = Object.freeze([
    'startsAt',
    'endsAt',
    'operationalStatus'
]);
const BOOKING_KIND_LABEL = Object.freeze({
    initial: '初診',
    follow_up: '回診'
});
const OPERATIONAL_STATUS_PREFIX = Object.freeze({
    arrived: '✅到診',
    completed: '已到診',
    cancelled: '取消',
    no_show: '爽約',
    follow_up_required: '待約'
});
/** Title word of the free event left at the original time of a reschedule. */
export const CALENDAR_RESCHEDULED_PREFIX = '改期';
export function clinicBookingKindLabel(bookingKind) {
    if (bookingKind === 'initial' || bookingKind === 'follow_up')
        return BOOKING_KIND_LABEL[bookingKind];
    return '';
}
export function clinicProjectionVersion(input) {
    return `${input.appointmentId}:${input.appointmentStatus}:${input.startsAt}`;
}
/** The status word at the start of a title; unchanged for a status without one. */
export function withCalendarStatusPrefix(appointmentStatus, title) {
    const prefix = OPERATIONAL_STATUS_PREFIX[appointmentStatus];
    return prefix === undefined
        ? title
        : `${prefix}${CALENDAR_ENTRY_SEPARATOR}${title}`;
}
/** Whether the word before the title, and free or busy, are those of the status. */
export function showsCalendarStatus(event, appointmentStatus) {
    const { summary, transparency } = event;
    const shown = Object.values(OPERATIONAL_STATUS_PREFIX).find((prefix) => typeof summary === 'string' &&
        summary.startsWith(`${prefix}${CALENDAR_ENTRY_SEPARATOR}`));
    return (shown === OPERATIONAL_STATUS_PREFIX[appointmentStatus] &&
        // Google leaves out the default, which is busy.
        (transparency ?? 'opaque') ===
            calendarTransparencyForStatus(appointmentStatus));
}
export function formatClinicCalendarSummary(input) {
    const kindLabel = clinicBookingKindLabel(input.bookingKind);
    const base = kindLabel === ''
        ? input.clinicName.trim()
        : `${input.clinicName.trim()} ${kindLabel}`.trim();
    const prefix = OPERATIONAL_STATUS_PREFIX[input.appointmentStatus];
    if (prefix === undefined)
        return base;
    return `${prefix}${CALENDAR_ENTRY_SEPARATOR}${input.clinicName.trim()}${CALENDAR_ENTRY_SEPARATOR}${kindLabel}`;
}
/**
 * The word for the booked items at the start of a title: that of the first item
 * that has one, and nothing when none has. A title names no operation, so each
 * of them is written as 止鼾, and never shows the id of an item. What the clinic
 * keeps stays as it was booked.
 */
export function calendarServiceWord(itemIds) {
    for (const itemId of itemIds) {
        if (!Object.hasOwn(SERVICE_LABELS, itemId))
            continue;
        const label = itemId.startsWith('procedure_')
            ? '止鼾'
            : SERVICE_LABELS[itemId];
        if (label === '止鼾' || label === '醫美')
            return label;
    }
    return '';
}
/**
 * Format the owner-approved title fields for the dedicated appointment
 * calendar. Missing or malformed required identity fragments fail closed so
 * callers can preserve the existing minimal clinic summary.
 */
export function formatClinicAppointmentTitle(input) {
    const kindLabel = clinicBookingKindLabel(input.bookingKind);
    const name = input.name?.trim();
    const phoneDigits = input.phoneDigits;
    const monthDay = /^--(\d{2})-(\d{2})$/.exec(input.birthMonthDay ?? '');
    if (kindLabel === '' ||
        name === undefined ||
        name === '' ||
        phoneDigits === undefined ||
        !/^\d{8,20}$/.test(phoneDigits) ||
        monthDay === null)
        return undefined;
    const month = Number(monthDay[1]);
    const day = Number(monthDay[2]);
    const date = new Date(Date.UTC(2000, month - 1, day));
    if (date.getUTCFullYear() !== 2000 ||
        date.getUTCMonth() !== month - 1 ||
        date.getUTCDate() !== day)
        return undefined;
    const { itemId, itemIds = itemId === undefined ? [] : [itemId] } = input;
    const serviceAndKind = `${calendarServiceWord(itemIds)}${kindLabel}`;
    const note = (input.patientNote ?? '')
        .replace(/\r\n?|\n|\u2028|\u2029/gu, ' ')
        .trim();
    const base = `${serviceAndKind}/${name}${phoneDigits} ${monthDay[1]}${monthDay[2]}`;
    return note === '' ? base : `${base}/${note}`;
}
export function buildClinicCalendarEventBody(input) {
    const prefix = OPERATIONAL_STATUS_PREFIX[input.appointmentStatus];
    const summary = input.title === undefined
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
        // Always explicit, never left to Google's default (`opaque`).
        transparency: input.transparency ??
            calendarTransparencyForStatus(input.appointmentStatus),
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
        },
        ...FOR_THE_CALENDAR_ONLY
    };
}
/**
 * The free "改期" event left at the original time of a reschedule: title is
 * "改期" + the original title, 30 minutes, free, and linked to no appointment.
 */
export function buildClinicRescheduledEventBody(input) {
    const base = input.title ??
        [input.clinicName.trim(), clinicBookingKindLabel(input.bookingKind)]
            .filter((part) => part !== '')
            .join(CALENDAR_ENTRY_SEPARATOR);
    return {
        id: input.eventId,
        summary: `${CALENDAR_RESCHEDULED_PREFIX}${CALENDAR_ENTRY_SEPARATOR}${base}`,
        description: '',
        location: input.clinicAddress,
        colorId: input.colorId,
        transparency: 'transparent',
        start: { dateTime: input.startsAt, timeZone: 'Asia/Taipei' },
        end: { dateTime: input.endsAt, timeZone: 'Asia/Taipei' },
        extendedProperties: {
            private: {
                [CALENDAR_SOURCE_PROPERTY]: CALENDAR_PROJECTION_SOURCE,
                [CALENDAR_ROLE_PROPERTY]: CALENDAR_ROLE_HISTORY,
                [CALENDAR_WRITE_CORRELATION_PROPERTY]: input.correlationId
            }
        },
        ...FOR_THE_CALENDAR_ONLY
    };
}
function collectKeys(value, keys) {
    if (Array.isArray(value)) {
        for (const item of value)
            collectKeys(item, keys);
        return;
    }
    if (value === null || typeof value !== 'object')
        return;
    for (const [key, nested] of Object.entries(value)) {
        keys.add(key);
        collectKeys(nested, keys);
    }
}
export function calendarPayloadForbiddenKeys(payload) {
    const keys = new Set();
    collectKeys(payload, keys);
    return CALENDAR_FORBIDDEN_PAYLOAD_KEYS.filter((key) => keys.has(key));
}
export function calendarPayloadUsesAllowlistedEventKeys(payload) {
    const allowed = new Set(CALENDAR_ALLOWED_EVENT_KEYS);
    return Object.keys(payload).every((key) => allowed.has(key));
}
export function assertClinicCalendarPayloadAllowlist(payload) {
    if (!calendarPayloadUsesAllowlistedEventKeys(payload)) {
        throw new Error('Calendar payload contains a key outside the event allowlist.');
    }
    const { attendees = [], visibility = 'default' } = payload;
    if (!Array.isArray(attendees) || attendees.length > 0)
        throw new Error('Calendar payload may not name guests.');
    if (visibility !== 'default')
        throw new Error('Calendar payload may not change who sees the event.');
    const forbidden = calendarPayloadForbiddenKeys(payload);
    if (forbidden.length > 0) {
        throw new Error(`Calendar payload contains forbidden fields: ${forbidden.join(', ')}.`);
    }
}
export function privateCalendarProperty(event, name) {
    const value = event.extendedProperties?.private?.[name];
    return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}
export function extractCalendarEventRange(event) {
    const start = event.start?.dateTime;
    const end = event.end?.dateTime;
    if (typeof start !== 'string' || typeof end !== 'string')
        return undefined;
    const startMs = parseRfc3339Timestamp(start);
    const endMs = parseRfc3339Timestamp(end);
    if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs)
        return undefined;
    return {
        startsAt: new Date(startMs).toISOString(),
        endsAt: new Date(endMs).toISOString()
    };
}
const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * The days of an all-day event, as the dates Google gives. A day is not an
 * instant: nothing is converted, so no time zone can move it. Google's
 * `start.date` is inclusive and its `end.date` exclusive:
 * https://developers.google.com/workspace/calendar/api/v3/reference/events
 */
export function extractCalendarAllDay(event) {
    const startDate = event.start?.date;
    const endDate = event.end?.date;
    if (typeof startDate !== 'string' ||
        typeof endDate !== 'string' ||
        !isValidLocalDate(startDate) ||
        !isValidLocalDate(endDate))
        return undefined;
    // Both parse as midnight UTC, so the difference is whole days.
    const days = (Date.parse(endDate) - Date.parse(startDate)) / DAY_MS;
    if (days < 1)
        return undefined;
    return days === 1 ? { startDate } : { startDate, endDate };
}
export function calendarLogicalKeyKind(logicalKey) {
    if (logicalKey.startsWith('calendar_history_'))
        return 'reschedule_history';
    if (logicalKey.startsWith('calendar_followup_'))
        return 'follow_up_reminder';
    if (logicalKey.startsWith('calendar_'))
        return 'appointment';
    return undefined;
}
/**
 * A link or appointment id taken from Calendar data is used as a document id
 * downstream, so it must be a plain opaque id and never a reserved Firestore
 * id (`__name__`).
 */
export function isCalendarLinkId(value) {
    return (typeof value === 'string' &&
        /^[A-Za-z0-9_-]{1,128}$/.test(value) &&
        !/^__.*__$/.test(value));
}
export function appointmentIdFromLogicalCalendarKey(logicalKey) {
    if (logicalKey.startsWith('calendar_history_'))
        return undefined;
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
export function resolveCalendarEventIdentity(event) {
    const rawLink = privateCalendarProperty(event, CALENDAR_LINK_PROPERTY);
    const linkId = isCalendarLinkId(rawLink) ? rawLink : undefined;
    if (isCalendarEventId(event.id)) {
        try {
            const logicalKey = fromCalendarEventId(event.id);
            const logicalKind = calendarLogicalKeyKind(logicalKey);
            const appointmentId = appointmentIdFromLogicalCalendarKey(logicalKey);
            const link = appointmentId === undefined || linkId === appointmentId
                ? linkId
                : undefined;
            return {
                ...(appointmentId === undefined ? {} : { appointmentId }),
                ...(logicalKind === undefined ? {} : { logicalKind }),
                ...(link === undefined ? {} : { linkId: link })
            };
        }
        catch {
            return linkId === undefined ? {} : { linkId };
        }
    }
    return linkId === undefined ? {} : { linkId };
}
/**
 * Our free "改期" event, by its id (which no edit can change) or, for a copy
 * Google gave a new id, by its role marker. Neither is a booking or a busy
 * time, so a sync leaves it out whatever staff did to it.
 */
export function isRescheduleHistoryEvent(event) {
    return (resolveCalendarEventIdentity(event).logicalKind === 'reschedule_history' ||
        privateCalendarProperty(event, CALENDAR_ROLE_PROPERTY) ===
            CALENDAR_ROLE_HISTORY);
}
export function isSelfProjectedCalendarEcho(input) {
    const source = privateCalendarProperty(input.event, CALENDAR_SOURCE_PROPERTY);
    const version = privateCalendarProperty(input.event, CALENDAR_PROJECTION_VERSION_PROPERTY);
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
    return (input.event.status !== 'cancelled' &&
        source === CALENDAR_PROJECTION_SOURCE &&
        linkId === input.appointmentId &&
        version === expected &&
        status === input.appointmentStatus &&
        range?.startsAt === input.startsAt);
}
/**
 * A follow-up reminder links to its finished source visit, so there is no live
 * appointment to compare it with. The worker's private markers prove it is our
 * own projection (the event id already proved the reminder namespace).
 */
export function isSelfProjectedFollowUpReminder(input) {
    return (input.event.status !== 'cancelled' &&
        privateCalendarProperty(input.event, CALENDAR_SOURCE_PROPERTY) ===
            CALENDAR_PROJECTION_SOURCE &&
        privateCalendarProperty(input.event, CALENDAR_LINK_PROPERTY) ===
            input.sourceAppointmentId);
}
function taipeiMinute(iso) {
    return new Date(Date.parse(iso) + 8 * 60 * 60 * 1000).getUTCMinutes();
}
export function isOnBookingKindGrid(startsAt, bookingKind) {
    if (!isUtcIsoTimestamp(startsAt))
        return false;
    return SLOT_MINUTE_MARKS[bookingKind].includes(taipeiMinute(startsAt));
}
export function inboundFieldAllowlist(changed) {
    const allowed = [];
    const ignored = [];
    for (const field of changed) {
        if (CALENDAR_INBOUND_MUTABLE_FIELDS.includes(field)) {
            allowed.push(field);
        }
        else
            ignored.push(field);
    }
    return { allowed, ignored };
}
