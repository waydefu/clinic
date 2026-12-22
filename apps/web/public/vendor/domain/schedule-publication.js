import { planAuditEvent } from './audit.js';
import { taipeiCalendarDate } from './booking-horizon.js';
import { DomainError } from './errors.js';
import { assertIdempotencyContext, planIdempotencyRecord } from './idempotency.js';
import { assertScheduleValid, assertScheduleVersionMatches, overlappingExtraOpenDates, planSlots, scheduleImpact } from './schedule.js';
import { assertUtcTimestamp } from './timestamp.js';
/**
 * Plans a schedule publication.
 *
 * Two things make this more than "regenerate the slots". First, publishing is
 * optimistically concurrent: the caller states which version it believes it is
 * replacing, and a mismatch is a conflict rather than a silent overwrite —
 * otherwise the second of two administrators editing at the same time would
 * erase the first one's work without either of them seeing it. Second, a
 * publication that would orphan a live appointment is refused, because the
 * patient would be holding a booking whose slot no longer exists.
 */
export function planSchedulePublication(request, current, existingSlots, appointments) {
    assertUtcTimestamp(request.requestedAt, 'requestedAt');
    assertIdempotencyContext(request.idempotency, request.audit.actorId);
    assertScheduleValid(request.draft);
    assertScheduleVersionMatches(request.expectedVersion, current);
    if (current.publishedHasClosures === true &&
        request.draft.closures === undefined) {
        throw new DomainError('SCHEDULE_VERSION_CONFLICT', 'The published schedule has closures this draft does not carry; reload before publishing.');
    }
    // Checked for every date from today on, not only the generated window: an
    // overlap further out would surface only once its date came into range.
    const overlapping = overlappingExtraOpenDates(request.draft, taipeiCalendarDate(request.requestedAt));
    if (overlapping.length > 0) {
        throw new DomainError('SCHEDULE_INTERVALS_OVERLAP', `Extra opening hours overlap the weekly hours on ${overlapping.join(', ')}.`);
    }
    const slots = planSlots(request.draft, existingSlots, request.slotGeneration);
    const orphaned = scheduleImpact(appointments, request.draft, request.requestedAt);
    if (orphaned.length > 0) {
        throw new DomainError('SCHEDULE_ORPHANS_APPOINTMENTS', `Publishing would leave ${orphaned.length} open appointment(s) without a slot.`);
    }
    const publishedVersion = current.publishedVersion + 1;
    return {
        publishedVersion,
        publishedAt: request.requestedAt,
        schedule: request.draft,
        slots,
        auditEvent: planAuditEvent({
            eventId: `audit_schedule_v${publishedVersion}`,
            occurredAt: request.requestedAt,
            action: 'schedule_published',
            resourceType: 'schedule',
            resourceId: 'schedule',
            before: {
                version: current.publishedVersion,
                slotCount: existingSlots.length
            },
            after: { version: publishedVersion, slotCount: slots.length },
            context: request.audit
        }),
        idempotencyRecord: planIdempotencyRecord(request.idempotency, `schedule_v${publishedVersion}`, request.requestedAt, 'schedule')
    };
}
