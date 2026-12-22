import { describe, expect, it } from 'vitest';

import {
  BASE_BACKOFF_SECONDS,
  MAX_ATTEMPTS,
  OUTBOX_MAX_ATTEMPTS,
  MAX_BACKOFF_SECONDS,
  assertOutboxTraceContext,
  backoffSeconds,
  fullJitterBackoffMilliseconds,
  isDue,
  parseOutboxSnapshot,
  planOutboxAttempt,
  type OutboxJob,
  type OutboxTraceContext
} from './outbox.js';
import { calendarEventIdForAppointment } from './calendar-event-id.js';
import { DomainError } from './errors.js';

const job: OutboxJob = {
  id: 'outbox_001',
  appointmentId: 'appointment_001',
  correlationId: 'corr_outbox_001',
  causationId: 'audit_appointment_001_confirmed',
  idempotencyKey: calendarEventIdForAppointment('appointment_001'),
  status: 'pending',
  attempts: 0
};

const NOW = '2026-07-21T09:00:00.000Z';

describe('outbox trace context', () => {
  it('requires opaque correlation and causation identifiers', () => {
    expect(() => assertOutboxTraceContext(job)).not.toThrow();
    expect(() =>
      assertOutboxTraceContext({ ...job, correlationId: '' })
    ).toThrow(/correlationId/);
    expect(() =>
      assertOutboxTraceContext({ ...job, causationId: 'patient/name' })
    ).toThrow(/causationId/);
    expect(() =>
      assertOutboxTraceContext({ ...job, causationId: 'a'.repeat(512) })
    ).not.toThrow();
    expect(() =>
      assertOutboxTraceContext({ ...job, causationId: 'a'.repeat(513) })
    ).toThrow(/causationId/);
    expect(() => assertOutboxTraceContext({} as OutboxTraceContext)).toThrow(
      /correlationId/
    );
  });
});

describe('backoffSeconds', () => {
  it('doubles each attempt from the base', () => {
    expect(backoffSeconds(1)).toBe(BASE_BACKOFF_SECONDS);
    expect(backoffSeconds(2)).toBe(BASE_BACKOFF_SECONDS * 2);
    expect(backoffSeconds(3)).toBe(BASE_BACKOFF_SECONDS * 4);
  });

  it('never exceeds the cap, so an outage is not made worse', () => {
    expect(backoffSeconds(20)).toBe(MAX_BACKOFF_SECONDS);
  });

  it.each([0, -1, 1.5, Number.POSITIVE_INFINITY])(
    'rejects an invalid attempt count (%s)',
    (attempts) => {
      expect(() => backoffSeconds(attempts)).toThrow(/positive integer/u);
    }
  );
});

describe('fullJitterBackoffMilliseconds', () => {
  it('maps an injected sample across the current exponential cap', () => {
    expect(fullJitterBackoffMilliseconds(1, 0)).toBe(1);
    expect(fullJitterBackoffMilliseconds(1, 0.5)).toBe(
      (BASE_BACKOFF_SECONDS * 1000) / 2
    );
    expect(fullJitterBackoffMilliseconds(1, 1)).toBe(
      BASE_BACKOFF_SECONDS * 1000
    );
    expect(fullJitterBackoffMilliseconds(20, 1)).toBe(
      MAX_BACKOFF_SECONDS * 1000
    );
  });

  it.each([-0.01, 1.01, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects an invalid random sample (%s)',
    (sample) => {
      expect(() => fullJitterBackoffMilliseconds(1, sample)).toThrow(
        /between 0 and 1/u
      );
    }
  );
});

describe('isDue', () => {
  it('is due when no attempt has been scheduled yet', () => {
    expect(isDue(job, NOW)).toBe(true);
  });

  it('is not due before its scheduled retry', () => {
    expect(
      isDue({ ...job, nextAttemptAt: '2026-07-21T09:30:00.000Z' }, NOW)
    ).toBe(false);
  });

  it('is due once the scheduled retry has passed', () => {
    expect(
      isDue({ ...job, nextAttemptAt: '2026-07-21T08:30:00.000Z' }, NOW)
    ).toBe(true);
  });

  it('ignores finished work', () => {
    expect(isDue({ ...job, status: 'completed' }, NOW)).toBe(false);
    expect(isDue({ ...job, status: 'dead_letter' }, NOW)).toBe(false);
  });
});

describe('planOutboxAttempt', () => {
  it('completes on success', () => {
    const decision = planOutboxAttempt(job, { kind: 'succeeded' }, NOW);
    expect(decision).toMatchObject({
      status: 'completed',
      attempts: 1,
      needsOperator: false
    });
  });

  it('schedules a backed-off retry on a retryable failure', () => {
    const decision = planOutboxAttempt(
      job,
      { kind: 'failed', reason: 'timeout', retryable: true },
      NOW
    );
    expect(decision.status).toBe('pending');
    expect(decision.attempts).toBe(1);
    expect(decision.lastError).toBe('timeout');
    expect(decision.needsOperator).toBe(false);
    expect(Date.parse(decision.nextAttemptAt!) - Date.parse(NOW)).toBe(
      BASE_BACKOFF_SECONDS * 1000
    );
  });

  it('dead-letters a non-retryable failure immediately', () => {
    const decision = planOutboxAttempt(
      job,
      { kind: 'failed', reason: 'invalid request', retryable: false },
      NOW
    );
    expect(decision).toMatchObject({
      status: 'dead_letter',
      attempts: 1,
      needsOperator: true
    });
    expect(decision.nextAttemptAt).toBeUndefined();
  });

  it('dead-letters once the attempt ceiling is reached', () => {
    const exhausted = { ...job, attempts: OUTBOX_MAX_ATTEMPTS - 1 };
    const decision = planOutboxAttempt(
      exhausted,
      { kind: 'failed', reason: '503', retryable: true },
      NOW
    );
    expect(decision.status).toBe('dead_letter');
    expect(decision.attempts).toBe(OUTBOX_MAX_ATTEMPTS);
    expect(decision.needsOperator).toBe(true);
  });

  it('keeps retrying right up to the ceiling', () => {
    const almost = { ...job, attempts: OUTBOX_MAX_ATTEMPTS - 2 };
    expect(
      planOutboxAttempt(
        almost,
        { kind: 'failed', reason: '503', retryable: true },
        NOW
      ).status
    ).toBe('pending');
  });

  it('gives a general job twice the pilot limit', () => {
    expect([MAX_ATTEMPTS, OUTBOX_MAX_ATTEMPTS]).toEqual([6, 12]);
  });

  it('never gives up on a removal that may still succeed', () => {
    for (const attempts of [OUTBOX_MAX_ATTEMPTS - 1, 100_000]) {
      const decision = planOutboxAttempt(
        { ...job, attempts },
        { kind: 'failed', reason: '503', retryable: true },
        NOW,
        { removal: true }
      );
      expect(decision).toMatchObject({
        status: 'pending',
        needsOperator: true
      });
      expect(Date.parse(decision.nextAttemptAt!) - Date.parse(NOW)).toBe(
        MAX_BACKOFF_SECONDS * 1000
      );
    }
  });

  it('asks for a person only once a removal reaches the limit', () => {
    expect(
      planOutboxAttempt(
        { ...job, attempts: OUTBOX_MAX_ATTEMPTS - 2 },
        { kind: 'failed', reason: '503', retryable: true },
        NOW,
        { removal: true }
      ).needsOperator
    ).toBe(false);
  });

  it('still dead-letters a removal that cannot succeed', () => {
    expect(
      planOutboxAttempt(
        job,
        { kind: 'failed', reason: '400', retryable: false },
        NOW,
        { removal: true }
      ).status
    ).toBe('dead_letter');
  });

  it('never stores an empty failure reason', () => {
    for (const retryable of [true, false])
      expect(
        planOutboxAttempt(job, { kind: 'failed', reason: '', retryable }, NOW)
          .lastError
      ).toBe('Unknown failure.');
  });

  it('refuses to reattempt finished work', () => {
    for (const status of ['completed', 'dead_letter'] as const) {
      expect(() =>
        planOutboxAttempt({ ...job, status }, { kind: 'succeeded' }, NOW)
      ).toThrow(/cannot be attempted again/i);
    }
  });
});

const codeOf = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    return error instanceof DomainError ? error.code : 'NOT_A_DOMAIN_ERROR';
  }
  return 'NO_ERROR';
};

describe('outbox UTC admission', () => {
  const invalidTimestamps = [
    '2026-02-29T00:00:00Z',
    '2026-02-31T00:00:00Z',
    '2028-02-29T24:00:00Z',
    '2028-02-29T00:00:00',
    '2028-02-29T08:00:00+08:00',
    '2028-02-29T00:00:00+00:00',
    'Jul 25 2026 Z'
  ];
  const validTimestamps = [
    ['2028-02-29T00:00:00Z', '2028-02-29T00:00:30.000Z'],
    ['2028-02-29T00:00:00.123Z', '2028-02-29T00:00:30.123Z'],
    ['2028-02-29T00:00:00.123456789Z', '2028-02-29T00:00:30.123Z']
  ] as const;

  it.each(invalidTimestamps)(
    'rejects an invalid stored timestamp (%s)',
    (timestamp) => {
      for (const field of ['nextAttemptAt', 'startsAt'] as const) {
        expect(
          codeOf(() =>
            parseOutboxSnapshot(job.id, { ...job, [field]: timestamp })
          )
        ).toBe('INVALID_VALUE');
      }
    }
  );

  it.each(invalidTimestamps)(
    'does not consider work due with an invalid deadline or clock (%s)',
    (timestamp) => {
      expect(isDue({ ...job, nextAttemptAt: timestamp }, NOW)).toBe(false);
      expect(isDue({ ...job, nextAttemptAt: NOW }, timestamp)).toBe(false);
    }
  );

  it.each(invalidTimestamps)(
    'rejects an invalid clock before completing or scheduling a retry (%s)',
    (timestamp) => {
      for (const outcome of [
        { kind: 'succeeded' },
        { kind: 'failed', reason: 'synthetic retry', retryable: true }
      ] as const) {
        expect(codeOf(() => planOutboxAttempt(job, outcome, timestamp))).toBe(
          'INVALID_TIMESTAMP'
        );
      }
    }
  );

  it.each(validTimestamps)(
    'preserves valid leap-day UTC inputs and schedules millisecond retries (%s)',
    (timestamp, nextAttemptAt) => {
      expect(
        parseOutboxSnapshot(job.id, {
          ...job,
          nextAttemptAt: timestamp,
          startsAt: timestamp
        })
      ).toMatchObject({ nextAttemptAt: timestamp, startsAt: timestamp });
      expect(isDue({ ...job, nextAttemptAt: timestamp }, timestamp)).toBe(true);
      expect(
        planOutboxAttempt(job, { kind: 'succeeded' }, timestamp)
      ).toMatchObject({ status: 'completed' });
      expect(
        planOutboxAttempt(
          job,
          { kind: 'failed', reason: 'synthetic retry', retryable: true },
          timestamp
        )
      ).toMatchObject({ status: 'pending', nextAttemptAt });
    }
  );
});

describe('parseOutboxSnapshot', () => {
  const id = 'outbox_001';
  const legacy = {
    appointmentId: 'appointment_001',
    correlationId: 'corr_outbox_001',
    causationId: 'audit_appointment_001_confirmed',
    idempotencyKey: calendarEventIdForAppointment('appointment_001'),
    status: 'pending',
    attempts: 0,
    nextAttemptAt: NOW
  };

  it('reads the legacy shape without a schema version', () => {
    expect(parseOutboxSnapshot(id, legacy)).toEqual({
      id,
      appointmentId: 'appointment_001',
      correlationId: 'corr_outbox_001',
      causationId: 'audit_appointment_001_confirmed',
      idempotencyKey: calendarEventIdForAppointment('appointment_001'),
      status: 'pending',
      attempts: 0,
      nextAttemptAt: NOW
    });
  });

  it('reads schema version 1 and optional fields', () => {
    expect(
      parseOutboxSnapshot(id, {
        ...legacy,
        schemaVersion: 1,
        appointmentStatus: 'confirmed',
        followUpSourceId: 'follow_up_001',
        lastError: 'transient',
        startsAt: '2030-01-02T04:00:00.000Z'
      })
    ).toEqual({
      id,
      appointmentId: 'appointment_001',
      correlationId: 'corr_outbox_001',
      causationId: 'audit_appointment_001_confirmed',
      idempotencyKey: calendarEventIdForAppointment('appointment_001'),
      status: 'pending',
      attempts: 0,
      nextAttemptAt: NOW,
      appointmentStatus: 'confirmed',
      followUpSourceId: 'follow_up_001',
      lastError: 'transient',
      startsAt: '2030-01-02T04:00:00.000Z'
    });
  });

  it('rejects an unknown status, schema version and non-objects', () => {
    expect(
      codeOf(() => parseOutboxSnapshot(id, { ...legacy, status: 'unknown' }))
    ).toBe('INVALID_VALUE');
    expect(
      codeOf(() => parseOutboxSnapshot(id, { ...legacy, schemaVersion: 2 }))
    ).toBe('INVALID_VALUE');
    expect(codeOf(() => parseOutboxSnapshot(id, null))).toBe('INVALID_VALUE');
  });

  it('reads retention markers and refuses unreadable or unmarked ones', () => {
    const archivedAt = '2030-01-01T00:00:00.000Z';
    expect(
      parseOutboxSnapshot(id, {
        ...legacy,
        retentionOperation: 'archive',
        retentionArchivedAt: archivedAt
      })
    ).toMatchObject({
      retentionOperation: 'archive',
      retentionArchivedAt: archivedAt
    });
    expect(
      parseOutboxSnapshot(id, { ...legacy, retentionOperation: 'restore' })
    ).toMatchObject({ retentionOperation: 'restore' });
    for (const bad of [
      { retentionOperation: 'archive' },
      { retentionOperation: 'delete' },
      { retentionOperation: 'restore', retentionArchivedAt: 'yesterday' }
    ]) {
      expect(codeOf(() => parseOutboxSnapshot(id, { ...legacy, ...bad }))).toBe(
        'INVALID_VALUE'
      );
    }
  });
});
