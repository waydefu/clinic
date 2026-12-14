import { describe, expect, it } from 'vitest';

import {
  CalendarPilotWorkerHealthResponseSchema,
  CalendarPilotWorkerLiveResponseSchema,
  CalendarPilotWorkerSyncResponseSchema,
  InternalTestOutboxDrainResponseSchema,
  InternalTestOutboxHealthResponseSchema,
  InternalTestOutboxLiveResponseSchema
} from './index.js';

const outboxSnapshot = {
  pending: 1,
  inProgress: 0,
  deadLettered: 0,
  oldestPendingAgeSeconds: 3
};

const cases = [
  [
    'pilot live',
    CalendarPilotWorkerLiveResponseSchema,
    { service: 'calendar-pilot-worker', status: 'ok' }
  ],
  [
    'pilot health',
    CalendarPilotWorkerHealthResponseSchema,
    {
      service: 'calendar-pilot-worker',
      status: 'degraded',
      health: 'degraded',
      snapshot: { pending: 0, processing: 0, failed: 1, deadLetter: 2 },
      alerts: [
        { code: 'failed_jobs_present', severity: 'immediate' },
        { code: 'dead_letter_jobs_present', severity: 'immediate' }
      ],
      inboundEnabled: true,
      outboundEnabled: null
    }
  ],
  [
    'pilot sync',
    CalendarPilotWorkerSyncResponseSchema,
    {
      acquired: true,
      processedJobs: 1,
      failedJobs: 0,
      sync: {
        mode: 'incremental',
        pages: 1,
        seen: 2,
        candidates: 1,
        skipped: 1,
        parseFailures: 0,
        malformed: 0,
        rebuiltAfterExpiredToken: false,
        completedAt: '2026-11-18T15:43:50.000Z'
      }
    }
  ],
  [
    'outbox live',
    InternalTestOutboxLiveResponseSchema,
    { service: 'internal-test-outbox-worker', status: 'ok' }
  ],
  [
    'outbox health',
    InternalTestOutboxHealthResponseSchema,
    {
      service: 'internal-test-outbox-worker',
      status: 'ok',
      snapshot: outboxSnapshot,
      alerts: [{ code: 'oldest_pending_age', severity: 'weekday' }],
      processingEnabled: true,
      attemptFailRate10m: 0.1
    }
  ],
  [
    'outbox drain',
    InternalTestOutboxDrainResponseSchema,
    {
      summary: { claimed: 1, completed: 1, retried: 0, deadLettered: 0 },
      snapshot: outboxSnapshot,
      alerts: [],
      attemptFailRate10m: 0
    }
  ]
] as const;

describe('worker response contracts', () => {
  it.each(cases)(
    '%s accepts a sample and rejects extras',
    (_name, schema, sample) => {
      expect(schema.safeParse(sample).success).toBe(true);
      expect(schema.safeParse({ ...sample, extra: 'x' }).success).toBe(false);
    }
  );

  it('accepts a sync summary without the optional sync block', () => {
    expect(
      CalendarPilotWorkerSyncResponseSchema.safeParse({
        acquired: false,
        processedJobs: 0,
        failedJobs: 0
      }).success
    ).toBe(true);
  });

  it('accepts outbox health without attemptFailRate10m', () => {
    expect(
      InternalTestOutboxHealthResponseSchema.safeParse({
        service: 'internal-test-outbox-worker',
        status: 'ok',
        snapshot: outboxSnapshot,
        alerts: [],
        processingEnabled: false
      }).success
    ).toBe(true);
  });
});
