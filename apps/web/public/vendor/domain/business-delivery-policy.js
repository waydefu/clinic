import { assertTaipeiCalendarDate, calculateBusinessDeliveryMilestones, calculateFormalOperationCheckpoint, maintenanceStartDateAfter, taipeiCalendarDateOf } from './business-delivery.js';
import { DomainError } from './errors.js';
import { assertUtcTimestamp } from './timestamp.js';
export const BUSINESS_DELIVERY_POLICY_VERSIONS = [
    'BD-POLICY-2026-09-29',
    'BD-POLICY-2026-11-24'
];
const POLICY_2026_09_29 = Object.freeze({
    version: 'BD-POLICY-2026-09-29',
    approvedOn: '2026-09-29',
    // Production use still needs professional privacy/legal review and
    // separate authority; the record approves the C1 synthetic scope only.
    applicableScopes: Object.freeze(['internal_synthetic']),
    milestones: Object.freeze({
        trialCalendarDays: 20,
        maxAdjustmentDays: 10,
        formalOperationCalendarMonths: 1
    }),
    maintenanceStart: 'day_after_final_payment',
    lateEventCutoffDays: 5,
    maintenanceFeesTwd: Object.freeze({ normal: 1800, unused: 500 }),
    reauthenticationMaxAgeSeconds: 600,
    export: Object.freeze({
        formats: Object.freeze(['csv']),
        downloadWindowHours: 24,
        maxDownloads: 3,
        fileRetentionDays: 7,
        // Engineering bound, not a policy value: one year per file keeps each
        // export inside a single atomic write.
        maxRangeDays: 366
    }),
    retention: Object.freeze({ recoverableDays: 30 }),
    termination: Object.freeze({
        minimumNoticeDays: 30,
        controlledCopyRetentionDays: 30
    })
});
/**
 * A-10 contract alignment (`docs/product/2026-11-24-business-delivery-policy-contract-alignment.md`):
 * trial 30 days, adjustment 30 days, maintenance from the formal launch date.
 * Everything else is identical to 09-29.
 */
const POLICY_2026_11_24 = Object.freeze({
    ...POLICY_2026_09_29,
    version: 'BD-POLICY-2026-11-24',
    approvedOn: '2026-11-24',
    milestones: Object.freeze({
        trialCalendarDays: 30,
        maxAdjustmentDays: 30,
        formalOperationCalendarMonths: 1
    }),
    maintenanceStart: 'formal_launch_date'
});
const APPROVED_POLICIES = Object.freeze({
    'BD-POLICY-2026-09-29': POLICY_2026_09_29,
    'BD-POLICY-2026-11-24': POLICY_2026_11_24
});
export function resolveApprovedBusinessDeliveryPolicy(version, scope) {
    const policy = BUSINESS_DELIVERY_POLICY_VERSIONS.includes(version ?? '')
        ? APPROVED_POLICIES[version]
        : undefined;
    if (policy === undefined) {
        throw new DomainError('INVALID_VALUE', 'business-delivery policy version is not approved.');
    }
    if (!policy.applicableScopes.includes(scope ?? '')) {
        throw new DomainError('INVALID_VALUE', 'business-delivery policy is not approved for this scope.');
    }
    return policy;
}
const MONTH_PATTERN = /^(\d{4})-(\d{2})$/;
/** Half-open UTC range `[startAt, endAt)` of one Taipei calendar month. */
export function taipeiMonthRange(month) {
    const match = MONTH_PATTERN.exec(month);
    const year = Number(match?.[1]);
    const monthNumber = Number(match?.[2]);
    if (!match || monthNumber < 1 || monthNumber > 12) {
        throw new DomainError('INVALID_VALUE', 'month must be YYYY-MM.');
    }
    const next = monthNumber === 12
        ? `${year + 1}-01`
        : `${year}-${String(monthNumber + 1).padStart(2, '0')}`;
    return {
        startAt: new Date(`${month}-01T00:00:00.000+08:00`).toISOString(),
        endAt: new Date(`${next}-01T00:00:00.000+08:00`).toISOString()
    };
}
/**
 * Decides whether a month's server-side usage events can be treated as the
 * whole truth. Ingress is written in the same transaction as the login or
 * booking it describes. Known capture gaps require manual review even after
 * the normal observation and late-event windows; they are never a silent zero
 * (`BD-POLICY-2026-09-29` §3).
 */
export function assessMonthlyUsageCompleteness(input) {
    assertUtcTimestamp(input.observedSince, 'observedSince');
    assertUtcTimestamp(input.now, 'now');
    if (!Number.isInteger(input.lateEventCutoffDays) ||
        input.lateEventCutoffDays < 0) {
        throw new DomainError('INVALID_VALUE', 'lateEventCutoffDays must be a non-negative integer.');
    }
    const range = taipeiMonthRange(input.month);
    const lockedAt = new Date(Date.parse(range.endAt) + input.lateEventCutoffDays * 86_400_000).toISOString();
    const observedSinceMs = Date.parse(input.observedSince);
    let completeness;
    if (observedSinceMs >= Date.parse(range.endAt))
        completeness = 'unknown';
    else if (observedSinceMs > Date.parse(range.startAt))
        completeness = 'partial';
    else if (Date.parse(input.now) < Date.parse(lockedAt))
        completeness = 'partial';
    else
        completeness = 'complete';
    if (input.hasCaptureGap === true && completeness === 'complete')
        completeness = 'partial';
    return { completeness, lockedAt };
}
/**
 * Pure milestone view. Elapsed time alone never satisfies a payment gate: the
 * final payment stays blocked until launch is acknowledged and one formal
 * operation month has passed, and then still needs the owner's confirmation.
 */
export function evaluateBusinessMilestones(input) {
    assertUtcTimestamp(input.now, 'now');
    const hasAdjustment = input.adjustmentDays !== undefined;
    if (input.firstEligibleUseAt === undefined && hasAdjustment)
        throw new DomainError('INVALID_VALUE', 'Missing trial first use.');
    const nowMs = Date.parse(input.now);
    const today = taipeiCalendarDateOf(input.now);
    let trial = { status: 'not_started' };
    if (input.firstEligibleUseAt !== undefined) {
        const calculated = calculateBusinessDeliveryMilestones({
            firstEligibleUse: {
                occurredAt: input.firstEligibleUseAt,
                actorKind: 'real_staff'
            },
            policy: input.policy.milestones,
            ...(input.adjustmentDays === undefined
                ? {}
                : { adjustmentDays: input.adjustmentDays })
        });
        const trialEnd = calculated.adjustedTrialEndExclusiveAt;
        trial = {
            status: nowMs < Date.parse(trialEnd) ? 'in_progress' : 'ended',
            startDate: calculated.firstEligibleUseDate,
            endExclusiveDate: calculated.adjustedTrialEndExclusiveDate
        };
    }
    const launch = input.acknowledgements.formalLaunch;
    if (launch === undefined) {
        return {
            trial,
            formalLaunch: { status: 'awaiting_acknowledgement' },
            formalOperation: { status: 'not_started' },
            finalPayment: { status: 'blocked' },
            maintenance: { status: 'not_started' }
        };
    }
    const checkpoint = calculateFormalOperationCheckpoint({
        launchDate: launch.launchDate,
        policy: input.policy.milestones
    });
    const reached = nowMs >= Date.parse(checkpoint.checkpointAt);
    const formalOperation = {
        status: reached ? 'reached' : 'in_progress',
        checkpointDate: checkpoint.checkpointDate
    };
    const formalLaunch = {
        status: 'acknowledged',
        ...launch
    };
    const payment = input.acknowledgements.finalPayment;
    // 11-24: maintenance runs from the launch date whether or not the final
    // payment is acknowledged; the final-payment gate is unchanged.
    const fromLaunch = input.policy.maintenanceStart === 'formal_launch_date';
    const launchMaintenance = {
        status: today >= launch.launchDate ? 'active' : 'scheduled',
        startDate: launch.launchDate
    };
    if (payment === undefined) {
        return {
            trial,
            formalLaunch,
            formalOperation,
            finalPayment: {
                status: reached ? 'awaiting_acknowledgement' : 'blocked'
            },
            maintenance: fromLaunch ? launchMaintenance : { status: 'not_started' }
        };
    }
    let startDate = maintenanceStartDateAfter(payment.acknowledgedAt);
    if (fromLaunch)
        startDate = launch.launchDate;
    return {
        trial,
        formalLaunch,
        formalOperation,
        finalPayment: {
            status: 'acknowledged',
            acknowledgedDate: taipeiCalendarDateOf(payment.acknowledgedAt)
        },
        maintenance: {
            status: today >= startDate ? 'active' : 'scheduled',
            startDate
        }
    };
}
/**
 * Display-only maintenance fee for one Taipei month. A fee is quoted only for
 * a month that lies wholly on or after the maintenance start date. A month
 * before the start, or the month the start falls in after its first day, is
 * `null` (a person reviews it): no proration rule is recorded, and a month
 * before maintenance started must never read as a fee (ADR-0008).
 */
export function monthlyMaintenanceFeeTwd(input) {
    taipeiMonthRange(input.month);
    if (input.maintenance.status === 'not_started')
        return null;
    // Both are YYYY-MM-DD Taipei dates, so string order is date order.
    if (input.maintenance.startDate > `${input.month}-01`)
        return null;
    if (input.usageClassification === 'used')
        return input.fees.normal;
    if (input.usageClassification === 'unused')
        return input.fees.unused;
    return null;
}
/**
 * Server-side precondition for a milestone confirmation. The client supplies
 * only the evidence reference (and the launch date); who and when come from
 * the server session and clock.
 */
export function assertMilestoneAcknowledgementAllowed(input) {
    assertUtcTimestamp(input.now, 'now');
    if (input.milestoneId === 'formal_launch') {
        if (input.launchDate === undefined) {
            throw new DomainError('INVALID_VALUE', 'launchDate is required.');
        }
        assertTaipeiCalendarDate(input.launchDate);
        if (input.launchDate > taipeiCalendarDateOf(input.now)) {
            throw new DomainError('INVALID_VALUE', 'launchDate cannot be in the future.');
        }
        return;
    }
    if (input.launchDate !== undefined) {
        throw new DomainError('INVALID_VALUE', 'launchDate belongs to the formal_launch milestone only.');
    }
    const status = evaluateBusinessMilestones({
        policy: input.policy,
        now: input.now,
        acknowledgements: input.acknowledgements
    });
    if (status.finalPayment.status !== 'awaiting_acknowledgement') {
        throw new DomainError('INVALID_VALUE', 'final payment cannot be confirmed before one formal operation month.');
    }
}
/**
 * Why the confirmed launch date may not be corrected, or `undefined` when it
 * may. Once the final payment is confirmed the launch date is settled and only
 * a person outside the system may resolve a mistake.
 */
export function launchDateCorrectionRefusal(input) {
    assertUtcTimestamp(input.now, 'now');
    assertTaipeiCalendarDate(input.launchDate);
    const { formalLaunch, finalPayment } = input.acknowledgements;
    if (formalLaunch === undefined)
        return 'launch_not_acknowledged';
    if (finalPayment !== undefined)
        return 'final_payment_acknowledged';
    if (input.launchDate === formalLaunch.launchDate)
        return 'date_unchanged';
    if (input.launchDate > taipeiCalendarDateOf(input.now))
        return 'date_in_future';
    return undefined;
}
/**
 * Half-open UTC range `[startAt, endAt)` covering the inclusive Taipei dates
 * `from`..`to`. Rejects an inverted range or one longer than `maxDays`.
 */
export function taipeiDateRange(input) {
    assertTaipeiCalendarDate(input.from);
    assertTaipeiCalendarDate(input.to);
    const startMs = Date.parse(`${input.from}T00:00:00.000+08:00`);
    const lastMs = Date.parse(`${input.to}T00:00:00.000+08:00`);
    const days = Math.round((lastMs - startMs) / 86_400_000) + 1;
    if (days < 1) {
        throw new DomainError('INVALID_VALUE', 'from must not be after to.');
    }
    if (days > input.maxDays) {
        throw new DomainError('INVALID_VALUE', 'the export range is too long.');
    }
    return {
        startAt: new Date(startMs).toISOString(),
        endAt: new Date(lastMs + 86_400_000).toISOString(),
        days
    };
}
