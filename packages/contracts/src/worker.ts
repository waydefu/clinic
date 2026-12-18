import { z } from 'zod';

/** JSON bodies served by the worker HTTP servers (200 responses only). */

const Count = z.number().int().nonnegative();
const AlertSeverity = z.enum(['weekday', 'immediate']);

export const CalendarPilotWorkerLiveResponseSchema = z
  .object({
    service: z.literal('calendar-pilot-worker'),
    status: z.literal('ok')
  })
  .strict();

export const CalendarPilotWorkerHealthResponseSchema = z
  .object({
    service: z.literal('calendar-pilot-worker'),
    status: z.enum(['ok', 'degraded']),
    health: z.enum(['ok', 'expired', 'degraded', 'disabled', 'missing']),
    snapshot: z
      .object({
        pending: Count,
        processing: Count,
        failed: Count,
        deadLetter: Count
      })
      .strict(),
    alerts: z.array(
      z
        .object({
          code: z.enum([
            'configuration_missing',
            'configuration_expired',
            'inbound_outbound_disabled',
            'sync_degraded',
            'failed_jobs_present',
            'dead_letter_jobs_present',
            'worker_lease_stuck',
            'sync_stale'
          ]),
          severity: AlertSeverity
        })
        .strict()
    ),
    inboundEnabled: z.boolean().nullable(),
    outboundEnabled: z.boolean().nullable()
  })
  .strict();

export const CalendarPilotWorkerSyncResponseSchema = z
  .object({
    acquired: z.boolean(),
    processedJobs: Count,
    failedJobs: Count,
    sync: z
      .object({
        mode: z.enum(['full', 'incremental']),
        pages: Count,
        seen: Count,
        candidates: Count,
        skipped: Count,
        parseFailures: Count,
        malformed: Count,
        rebuiltAfterExpiredToken: z.boolean(),
        completedAt: z.string().min(1)
      })
      .strict()
      .optional()
  })
  .strict();

export const InternalTestOutboxLiveResponseSchema = z
  .object({
    service: z.literal('internal-test-outbox-worker'),
    status: z.literal('ok')
  })
  .strict();

const OutboxSnapshotSchema = z
  .object({
    pending: Count,
    inProgress: Count,
    deadLettered: Count,
    oldestPendingAgeSeconds: z.number().nonnegative()
  })
  .strict();

const OutboxAlertsSchema = z.array(
  z
    .object({
      code: z.enum([
        'calendar_attempt_fail_rate',
        'empty_batches_with_pending',
        'oldest_pending_age',
        'dead_letter_present',
        'calendar_invariants_violation',
        'calendar_invariants_incomplete',
        'calendar_invariants_stale'
      ]),
      severity: AlertSeverity
    })
    .strict()
);

export const InternalTestOutboxHealthResponseSchema = z
  .object({
    service: z.literal('internal-test-outbox-worker'),
    status: z.enum(['ok', 'degraded']),
    snapshot: OutboxSnapshotSchema,
    alerts: OutboxAlertsSchema,
    processingEnabled: z.boolean(),
    attemptFailRate10m: z.number().nonnegative().optional()
  })
  .strict();

export const InternalTestOutboxDrainResponseSchema = z
  .object({
    summary: z
      .object({
        claimed: Count,
        completed: Count,
        retried: Count,
        deadLettered: Count
      })
      .strict(),
    snapshot: OutboxSnapshotSchema,
    alerts: OutboxAlertsSchema,
    attemptFailRate10m: z.number().nonnegative()
  })
  .strict();

/** The nightly calendar check's result: counts and fixed codes, never an id. */
export const InternalTestOutboxInvariantsResponseSchema = z
  .object({
    schemaVersion: z.literal(1),
    trigger: z.enum(['schedule', 'manual']),
    startedAt: z.string().min(1),
    completedAt: z.string().min(1),
    windowFromUtc: z.string().min(1),
    windowToUtc: z.string().min(1),
    incomplete: z.boolean(),
    incompleteReason: z
      .enum(['deadline', 'read_failed', 'unreadable_record'])
      .optional(),
    passed: z.boolean(),
    results: z.array(
      z
        .object({
          code: z.enum([
            'one_main_event',
            'event_matches_booking',
            'reschedule_events',
            'no_orphan_events',
            'follow_up_events',
            'delivery_in_time'
          ]),
          checked: Count,
          violations: Count,
          inProgress: Count
        })
        .strict()
    ),
    purgeAt: z.string().min(1)
  })
  .strict();
