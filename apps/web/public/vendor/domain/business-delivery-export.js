import { DomainError } from './errors.js';
import { isUtcIsoTimestamp } from './timestamp.js';
const OPAQUE_IDENTIFIER = /^[A-Za-z0-9_-]{1,128}$/;
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const MAX_EXPORT_PAGE_SIZE = 1000;
function assertOpaque(value, fieldName) {
    if (!OPAQUE_IDENTIFIER.test(value)) {
        throw new DomainError('INVALID_VALUE', `${fieldName} must be opaque.`);
    }
}
function assertFieldName(value) {
    if (!FIELD_NAME.test(value)) {
        throw new DomainError('INVALID_VALUE', 'export field names must be safe identifiers.');
    }
}
function assertUniqueFields(fields) {
    if (fields.length === 0) {
        throw new DomainError('INVALID_VALUE', 'export fields must not be empty.');
    }
    const seen = new Set();
    for (const field of fields) {
        assertFieldName(field);
        if (seen.has(field)) {
            throw new DomainError('INVALID_VALUE', 'export fields must be unique.');
        }
        seen.add(field);
    }
}
/**
 * Plans an export only after both authorization and sensitive-operation
 * re-authentication have already been verified by the server boundary.
 * No role is inferred here because Q-EXPORT still belongs to owner policy.
 */
export function planBusinessDataExport(input) {
    assertUniqueFields(input.allowedFields);
    assertUniqueFields(input.requestedFields);
    for (const field of input.requestedFields) {
        if (!input.allowedFields.includes(field)) {
            throw new DomainError('DELEGATION_NOT_AUTHORIZED', 'the requested export field is not in the approved allowlist.');
        }
    }
    if (!input.proof.authorized || !input.proof.reauthenticated) {
        throw new DomainError('DELEGATION_NOT_AUTHORIZED', 'export authorization and re-authentication are required.');
    }
    assertOpaque(input.proof.scopeId, 'export.scopeId');
    assertOpaque(input.proof.requestId, 'export.requestId');
    assertOpaque(input.proof.authorizationReference, 'export.authorizationReference');
    assertOpaque(input.proof.reauthenticationReference, 'export.reauthenticationReference');
    if (input.format !== 'csv' && input.format !== 'xlsx') {
        throw new DomainError('INVALID_VALUE', 'export format is unsupported.');
    }
    return {
        format: input.format,
        fields: Object.freeze([...input.requestedFields]),
        scopeId: input.proof.scopeId,
        requestId: input.proof.requestId,
        authorizationReference: input.proof.authorizationReference,
        reauthenticationReference: input.proof.reauthenticationReference
    };
}
/**
 * Validates a bounded page descriptor. Cursor values are opaque and are never
 * interpreted as a patient id, sort key, token, or database document.
 */
export function planBusinessExportPage(input) {
    if (!Number.isInteger(input.sequence) || input.sequence < 1) {
        throw new DomainError('INVALID_VALUE', 'export page sequence must be positive.');
    }
    if (!Number.isInteger(input.pageSize) ||
        input.pageSize < 1 ||
        input.pageSize > MAX_EXPORT_PAGE_SIZE) {
        throw new DomainError('INVALID_VALUE', 'export page size is out of range.');
    }
    for (const [name, cursor] of [
        ['cursor', input.cursor ?? null],
        ['nextCursor', input.nextCursor ?? null]
    ]) {
        if (cursor !== null)
            assertOpaque(cursor, `export.${name}`);
    }
    if (input.hasMore !==
        (input.nextCursor !== undefined && input.nextCursor !== null)) {
        throw new DomainError('INVALID_VALUE', 'export hasMore must agree with nextCursor.');
    }
    return {
        sequence: input.sequence,
        pageSize: input.pageSize,
        cursor: input.cursor ?? null,
        nextCursor: input.nextCursor ?? null,
        hasMore: input.hasMore
    };
}
function safeCellText(value) {
    if (value === null)
        return '';
    // Control characters mean nothing in a cell; only line breaks and tabs stay.
    const text = String(value)
        .replace(/\r\n?/g, '\n')
        .replace(/(?![\n\t])\p{Cc}/gu, '');
    // Spreadsheet viewers may calculate a cell that begins with one of these
    // characters. An apostrophe in front keeps the value as it is and makes it
    // plain text. Whitespace and invisible characters before it do not count,
    // and the full-width, small and minus-sign forms are the same characters.
    return /^[\s\p{Cf}\p{DI}]*[=+\-@＝＋－＠﹦﹢﹣﹫−]/u.test(text)
        ? `'${text}`
        : text;
}
function csvCell(value) {
    const text = safeCellText(value);
    // Tabs and semicolons too: a program that splits on them would otherwise cut
    // the cell, and its second half may begin with a formula character.
    return /[",;\t\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
/**
 * Renders one UTF-8 CSV page. The UTF-8 BOM helps spreadsheet applications
 * preserve Traditional Chinese text; values are escaped and formula-safe.
 * Only requested headers are read, so unexpected row fields cannot leak.
 */
export function renderBusinessExportCsvPage(input) {
    assertUniqueFields(input.fields);
    const lines = [input.fields.map(csvCell).join(',')];
    for (const row of input.rows) {
        lines.push(input.fields.map((field) => csvCell(row[field] ?? null)).join(','));
    }
    return `\uFEFF${lines.join('\r\n')}\r\n`;
}
/**
 * The approved CP-04 export columns (`BD-POLICY-2026-09-29` §1) in file order,
 * with the Traditional Chinese header each one prints. Field keys stay ASCII
 * so the allowlist checks above apply unchanged.
 */
export const BUSINESS_EXPORT_COLUMNS = Object.freeze([
    Object.freeze({ field: 'name', label: '姓名' }),
    Object.freeze({ field: 'phone', label: '電話' }),
    Object.freeze({ field: 'birthMonthDay', label: '生日（月-日）' }),
    Object.freeze({ field: 'nationality', label: '國籍' }),
    Object.freeze({ field: 'startsAt', label: '預約時間（台北）' }),
    Object.freeze({ field: 'bookingKind', label: '初診／回診' }),
    Object.freeze({ field: 'service', label: '服務' }),
    Object.freeze({ field: 'status', label: '狀態' }),
    Object.freeze({ field: 'patientNote', label: '患者備註' }),
    // CSV-STAFF-NOTE-2026-12-01: the counter's operational note, C1 only.
    Object.freeze({ field: 'staffNote', label: '櫃台備註' })
]);
export const BUSINESS_EXPORT_FIELDS = Object.freeze(BUSINESS_EXPORT_COLUMNS.map((column) => column.field));
/**
 * Item ids to display labels. The `procedure_*` ids are the counter workbench's
 * `WORKBENCH_PROCEDURES`; a test keeps the two lists identical.
 */
// Marked pure so the browser bundles that pull in this barrel can drop it.
export const SERVICE_LABELS = 
/* @__PURE__ */ Object.freeze({
    service_snoring: '止鼾',
    service_aesthetic: '醫美',
    procedure_septum: '鼻中膈彎曲',
    procedure_turbinate_rf: '下鼻甲 RF',
    procedure_turbinate_cautery: '下鼻甲電燒',
    procedure_posterior_nasal_nerve: '後鼻神經阻斷',
    procedure_soft_palate: '軟顎懸壅垂'
});
/** An unknown id never reaches a file or screen as a raw code. */
export function serviceLabel(itemId) {
    return Object.hasOwn(SERVICE_LABELS, itemId)
        ? (SERVICE_LABELS[itemId] ?? '其他項目')
        : '其他項目';
}
/**
 * Counter note tags (STAFF-NOTE-2026-11-28) to display labels; a test keeps
 * them identical to the workbench's `BOOKING_NOTE_TAGS`.
 */
export const STAFF_NOTE_TAG_LABELS = 
/* @__PURE__ */ Object.freeze({
    same_day: '當天到',
    overseas: '國外客',
    long_distance: '遠距離'
});
/** Tags first, then the free text; blank when the counter wrote nothing. */
function staffNoteCell(tags, text) {
    const tagText = (tags ?? [])
        .map((tag) => Object.hasOwn(STAFF_NOTE_TAG_LABELS, tag)
        ? (STAFF_NOTE_TAG_LABELS[tag] ?? '其他註記')
        : '其他註記')
        .join('、');
    const parts = [tagText, (text ?? '').trim()].filter((part) => part !== '');
    return parts.length === 0 ? null : parts.join('；');
}
/**
 * Appointment status wording shared by the workbench, the CSV export and the
 * search detail (short words, owner's answer on 2026-12-23, issue 927). The web copy (apps/web/public/modules/constants.js) cannot
 * import this because of the home-page size budget; a unit test compares them.
 */
export const APPOINTMENT_STATUS_LABELS = Object.freeze({
    confirmed: '已約',
    arrived: '已到診',
    cancellation_requested: '取消待確認',
    follow_up_required: '要回診',
    completed: '已完成',
    cancelled: '已取消',
    no_show: '爽約'
});
/**
 * Excel reads a bare `0912000001` as a number and drops the leading zero, so
 * the export groups digits with hyphens, which spreadsheets keep as text.
 */
function displayPhone(digits) {
    if (digits === undefined || !/^\d{8,20}$/.test(digits))
        return null;
    if (/^09\d{8}$/.test(digits))
        return `${digits.slice(0, 4)}-${digits.slice(4, 7)}-${digits.slice(7)}`;
    return `${digits.slice(0, 2)}-${digits.slice(2)}`;
}
function taipeiDateTime(isoUtc) {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Taipei',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23'
    }).formatToParts(new Date(isoUtc));
    const part = (type) => parts.find((item) => item.type === type)?.value ?? '';
    return `${part('year')}-${part('month')}-${part('day')} ${part('hour')}:${part('minute')}`;
}
/**
 * Maps one stored appointment and its patient to the approved columns. A
 * value the server does not hold (for example a record created before contact
 * storage) is left blank; nothing is guessed or derived.
 */
export function toBusinessExportRow(input) {
    const monthDay = /^--(\d{2})-(\d{2})$/.exec(input.birthMonthDay ?? '');
    return {
        name: input.name ?? null,
        phone: displayPhone(input.phoneDigits),
        birthMonthDay: monthDay ? `${monthDay[1]}-${monthDay[2]}` : null,
        nationality: input.nationality === 'domestic'
            ? '本國'
            : input.nationality === 'foreign'
                ? '外國'
                : null,
        startsAt: input.startsAt !== undefined && isUtcIsoTimestamp(input.startsAt)
            ? taipeiDateTime(input.startsAt)
            : null,
        bookingKind: input.bookingKind === 'initial'
            ? '初診'
            : input.bookingKind === 'follow_up'
                ? '回診'
                : null,
        service: input.itemId === undefined
            ? null
            : (input.itemIds !== undefined && input.itemIds.length > 1
                ? input.itemIds
                : [input.itemId])
                .map(serviceLabel)
                .join('、'),
        status: input.status === undefined
            ? null
            : (APPOINTMENT_STATUS_LABELS[input.status] ?? input.status),
        patientNote: input.patientNote ?? null,
        staffNote: staffNoteCell(input.noteTags, input.noteText)
    };
}
/**
 * Renders a complete CSV file whose header row is the approved Chinese labels
 * instead of the field keys. Same escaping and formula protection as the page
 * renderer. Phones are hyphen-grouped by `toBusinessExportRow`.
 */
export function renderBusinessExportCsvFile(input) {
    const page = renderBusinessExportCsvPage({
        fields: BUSINESS_EXPORT_FIELDS,
        rows: input.rows
    });
    const header = BUSINESS_EXPORT_COLUMNS.map((column) => csvCell(column.label)).join(',');
    const firstBreak = page.indexOf('\r\n');
    return `\uFEFF${header}${page.slice(firstBreak)}`;
}
