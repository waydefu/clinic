import { CALENDAR_RESCHEDULE_HISTORY_MAX } from './calendar-event-id.js';
import { DomainError } from './errors.js';
import { assertUtcTimestamp, isUtcIsoTimestamp } from './timestamp.js';
/** 連續失敗達此次數即進入死信，改由人工處理。 */
export const MAX_ATTEMPTS = 6;
/** 指數退避的基數與上限，避免外部服務故障時把它打得更慘。 */
export const BASE_BACKOFF_SECONDS = 30;
export const MAX_BACKOFF_SECONDS = 3600;
function assertOpaqueTraceId(value, fieldName, maxLength) {
    if (typeof value !== 'string' ||
        value.length < 1 ||
        value.length > maxLength ||
        !/^[A-Za-z0-9_-]+$/.test(value)) {
        throw new DomainError('INVALID_VALUE', `${fieldName} must be an opaque identifier.`);
    }
}
/** Runtime guard for persisted jobs before an external adapter is invoked. */
export function assertOutboxTraceContext(context) {
    assertOpaqueTraceId(context.correlationId, 'outbox.correlationId', 128);
    // Causation names the Audit v2 event, whose executable contract allows 512.
    assertOpaqueTraceId(context.causationId, 'outbox.causationId', 512);
}
/** Write-side guard: the same rule the worker applies when it reads the job. */
export function outboxJobId(id) {
    try {
        assertOutboxIdentifier(id, 'id');
    }
    catch {
        throw new DomainError('INVALID_VALUE', 'The outbox job id is invalid.');
    }
    return id;
}
function isOutboxStatus(value) {
    return (value === 'pending' ||
        value === 'in_progress' ||
        value === 'completed' ||
        value === 'dead_letter');
}
function assertOutboxIdentifier(value, fieldName) {
    if (!/^[A-Za-z0-9_:-]{1,128}$/.test(value)) {
        throw new Error(fieldName);
    }
}
function optionalString(record, fieldName) {
    if (!Object.prototype.hasOwnProperty.call(record, fieldName)) {
        return undefined;
    }
    const value = record[fieldName];
    if (typeof value !== 'string' || value === '') {
        throw new Error(fieldName);
    }
    return value;
}
/**
 * Dual-read a persisted outbox job. Legacy documents without
 * `schemaVersion` still parse. A present version must be `1`. Corrupt
 * fields and unknown status fail closed. This is not a dual-write.
 */
export function parseOutboxSnapshot(id, data) {
    try {
        assertOutboxIdentifier(id, 'id');
        if (data === null || typeof data !== 'object' || Array.isArray(data)) {
            throw new Error();
        }
        const record = data;
        if (Object.prototype.hasOwnProperty.call(record, 'schemaVersion') &&
            record['schemaVersion'] !== 1) {
            throw new Error();
        }
        const appointmentId = record['appointmentId'];
        const idempotencyKey = record['idempotencyKey'];
        const status = record['status'];
        const attempts = record['attempts'];
        if (typeof appointmentId !== 'string' || appointmentId === '') {
            throw new Error();
        }
        if (typeof idempotencyKey !== 'string' || idempotencyKey === '') {
            throw new Error();
        }
        if (!isOutboxStatus(status)) {
            throw new Error();
        }
        if (typeof attempts !== 'number' ||
            !Number.isInteger(attempts) ||
            attempts < 0) {
            throw new Error();
        }
        assertOutboxIdentifier(appointmentId, 'appointmentId');
        const correlationId = record['correlationId'];
        const causationId = record['causationId'];
        if (typeof correlationId !== 'string' || typeof causationId !== 'string') {
            throw new Error();
        }
        assertOutboxTraceContext({ correlationId, causationId });
        const appointmentStatus = optionalString(record, 'appointmentStatus');
        const followUpSourceId = optionalString(record, 'followUpSourceId');
        if (followUpSourceId !== undefined) {
            assertOutboxIdentifier(followUpSourceId, 'followUpSourceId');
        }
        const nextAttemptAt = optionalString(record, 'nextAttemptAt');
        if (nextAttemptAt !== undefined) {
            assertUtcTimestamp(nextAttemptAt, 'nextAttemptAt');
        }
        const lastError = optionalString(record, 'lastError');
        const startsAt = optionalString(record, 'startsAt');
        if (startsAt !== undefined) {
            assertUtcTimestamp(startsAt, 'startsAt');
        }
        const historyAddStartsAt = optionalString(record, 'historyAddStartsAt');
        if (historyAddStartsAt !== undefined) {
            assertUtcTimestamp(historyAddStartsAt, 'historyAddStartsAt');
        }
        const historyRemoveStartsAt = record['historyRemoveStartsAt'];
        if (historyRemoveStartsAt !== undefined) {
            if (!Array.isArray(historyRemoveStartsAt) ||
                historyRemoveStartsAt.length > CALENDAR_RESCHEDULE_HISTORY_MAX ||
                !historyRemoveStartsAt.every((value) => typeof value === 'string' && isUtcIsoTimestamp(value))) {
                throw new Error();
            }
        }
        const retentionOperation = optionalString(record, 'retentionOperation');
        if (retentionOperation !== undefined &&
            retentionOperation !== 'archive' &&
            retentionOperation !== 'restore') {
            throw new Error();
        }
        const retentionArchivedAt = optionalString(record, 'retentionArchivedAt');
        if (retentionArchivedAt !== undefined) {
            assertUtcTimestamp(retentionArchivedAt, 'retentionArchivedAt');
        }
        // An archive job without its episode marker could not be told from a
        // stale one: refuse it instead of guessing.
        if (retentionOperation === 'archive' && retentionArchivedAt === undefined) {
            throw new Error();
        }
        return {
            id,
            appointmentId,
            idempotencyKey,
            status,
            attempts,
            correlationId,
            causationId,
            ...(appointmentStatus === undefined ? {} : { appointmentStatus }),
            ...(followUpSourceId === undefined ? {} : { followUpSourceId }),
            ...(nextAttemptAt === undefined ? {} : { nextAttemptAt }),
            ...(lastError === undefined ? {} : { lastError }),
            ...(startsAt === undefined ? {} : { startsAt }),
            ...(retentionOperation === undefined ? {} : { retentionOperation }),
            ...(retentionArchivedAt === undefined ? {} : { retentionArchivedAt }),
            ...(historyAddStartsAt === undefined ? {} : { historyAddStartsAt }),
            ...(historyRemoveStartsAt === undefined
                ? {}
                : { historyRemoveStartsAt: historyRemoveStartsAt })
        };
    }
    catch {
        throw new DomainError('INVALID_VALUE', 'The outbox job is unreadable.');
    }
}
export function backoffSeconds(attempts) {
    if (!Number.isInteger(attempts) || attempts < 1)
        throw new DomainError('INVALID_VALUE', 'attempts must be a positive integer.');
    const raw = BASE_BACKOFF_SECONDS * 2 ** (attempts - 1);
    return Math.min(raw, MAX_BACKOFF_SECONDS);
}
/**
 * Full-jitter delay for one retry.
 *
 * The caller supplies the random sample so this domain helper stays pure and
 * deterministic under test. A one-millisecond floor prevents an exact zero
 * sample from producing a tight retry loop; the worker also attempts each job
 * at most once per batch.
 */
export function fullJitterBackoffMilliseconds(attempts, sample) {
    if (!Number.isFinite(sample) || sample < 0 || sample > 1)
        throw new DomainError('INVALID_VALUE', 'full-jitter sample must be between 0 and 1.');
    return Math.max(1, Math.floor(backoffSeconds(attempts) * 1000 * sample));
}
/** 只有 pending 且已到重試時間的工作可被取用。 */
export function isDue(job, now) {
    if (job.status !== 'pending' || !isUtcIsoTimestamp(now))
        return false;
    if (job.nextAttemptAt === undefined)
        return true;
    return (isUtcIsoTimestamp(job.nextAttemptAt) &&
        Date.parse(job.nextAttemptAt) <= Date.parse(now));
}
export function planOutboxAttempt(job, outcome, now) {
    if (job.status === 'completed' || job.status === 'dead_letter') {
        throw new DomainError('INVALID_VALUE', 'A finished outbox job cannot be attempted again.');
    }
    assertUtcTimestamp(now, 'now');
    const attempts = job.attempts + 1;
    if (outcome.kind === 'succeeded') {
        return { status: 'completed', attempts, needsOperator: false };
    }
    // 不可重試的錯誤（例如請求本身無效）直接進死信，不浪費退避週期。
    if (!outcome.retryable) {
        return {
            status: 'dead_letter',
            attempts,
            lastError: outcome.reason,
            needsOperator: true
        };
    }
    if (attempts >= MAX_ATTEMPTS) {
        return {
            status: 'dead_letter',
            attempts,
            lastError: outcome.reason,
            needsOperator: true
        };
    }
    const nextAttemptAt = new Date(Date.parse(now) + backoffSeconds(attempts) * 1000).toISOString();
    return {
        status: 'pending',
        attempts,
        nextAttemptAt,
        lastError: outcome.reason,
        needsOperator: false
    };
}
