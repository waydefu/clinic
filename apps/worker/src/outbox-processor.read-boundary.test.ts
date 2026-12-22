import type { Firestore, Transaction } from 'firebase-admin/firestore';
import { calendarEventIdForAppointment } from '@beauessence/domain';
import { describe, expect, it, vi } from 'vitest';

import {
  APPOINTMENTS_COLLECTION,
  OUTBOX_COLLECTION,
  OutboxProcessor,
  PATIENTS_COLLECTION
} from './outbox-processor.js';

const NOW = '2028-02-29T00:00:00Z';
const LEAK = 'SENTINEL_STORED_VALUE';
const VALID_APPOINTMENT = {
  status: 'confirmed',
  startsAt: NOW,
  bookingKind: 'initial',
  slotId: 'synthetic_slot',
  patientId: 'synthetic_patient'
};

// Query and transaction doubles: the claim and the settlement see one stored job.
function setup(
  appointment: Record<string, unknown>,
  onProject?: (stored: Record<string, unknown>) => void,
  appointmentReadError?: Error
) {
  const stored: Record<string, unknown> = {
    appointmentId: 'synthetic-appointment',
    correlationId: 'corr_synthetic_job',
    causationId: 'audit_synthetic_job',
    idempotencyKey: calendarEventIdForAppointment('synthetic-appointment'),
    status: 'pending',
    attempts: 0,
    nextAttemptAt: NOW
  };
  const snapshot = {
    id: 'synthetic-job',
    exists: true,
    data: () => ({ ...stored })
  };
  const update = vi.fn(
    (_reference: unknown, patch: Record<string, unknown>) => {
      Object.assign(stored, patch);
    }
  );
  const transaction = { get: vi.fn(() => Promise.resolve(snapshot)), update };
  const query = {
    where: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    get: vi.fn(() => Promise.resolve({ docs: [snapshot] })),
    doc: (id: string) => ({ id })
  };
  const collection = vi.fn((name: string) => {
    if (name === OUTBOX_COLLECTION) return query;
    if (name === APPOINTMENTS_COLLECTION)
      return {
        doc: () => ({
          get: () =>
            appointmentReadError !== undefined
              ? Promise.reject(appointmentReadError)
              : Promise.resolve({
                  id: 'synthetic-appointment',
                  exists: true,
                  data: () => appointment
                })
        })
      };
    if (name === PATIENTS_COLLECTION)
      return {
        doc: () => ({ get: () => Promise.resolve({ exists: false }) })
      };
    throw new Error('Unexpected collection in synthetic fixture.');
  });
  const calendar = {
    project: vi.fn(() => {
      onProject?.(stored);
      return Promise.resolve();
    }),
    ready: vi.fn(() => Promise.resolve())
  };
  const processor = new OutboxProcessor(
    {
      collection,
      runTransaction: vi.fn(
        async (run: (tx: Transaction) => Promise<unknown>) =>
          run(transaction as unknown as Transaction)
      )
    } as unknown as Firestore,
    calendar,
    undefined,
    undefined,
    () => 0,
    'synthetic-worker'
  );
  return { processor, stored, update, calendar };
}

describe('outbox worker read boundary', () => {
  it('projects a readable appointment', async () => {
    const { processor, calendar } = setup(VALID_APPOINTMENT);
    await expect(processor.processDue(NOW, 1)).resolves.toMatchObject({
      completed: 1
    });
    expect(calendar.project).toHaveBeenCalledOnce();
  });

  it('settles a failed appointment read as a retry of that job', async () => {
    const { processor, stored, calendar } = setup(
      VALID_APPOINTMENT,
      undefined,
      new Error('Synthetic read failure.')
    );
    await expect(processor.processDue(NOW, 1)).resolves.toEqual({
      claimed: 1,
      completed: 0,
      retried: 1,
      deadLettered: 0
    });
    expect(calendar.project).not.toHaveBeenCalled();
    expect(stored).toMatchObject({ status: 'pending', leaseExpiresAt: null });
  });

  it.each([
    [{ appointmentStatus: 'deleted', attempts: 40 }, 'pending'],
    [
      {
        retentionOperation: 'archive',
        retentionArchivedAt: NOW,
        attempts: 40
      },
      'pending'
    ],
    // One short of the limit: only a removal is ever claimed beyond it.
    [{ appointmentStatus: 'cancelled', attempts: 11 }, 'dead_letter']
  ])(
    'decides from the stored job %o when the read fails at the limit',
    async (fields, status) => {
      const { processor, stored } = setup(
        VALID_APPOINTMENT,
        undefined,
        // gRPC UNAVAILABLE: a passing store fault, unlike any other error.
        Object.assign(new Error('Synthetic read failure.'), { code: 14 })
      );
      Object.assign(stored, fields);
      await processor.processDue(NOW, 1);
      expect(stored['status']).toBe(status);
    }
  );

  it('keeps the count of a job past the limit when the read fails, whatever it says', async () => {
    const { processor, stored } = setup(
      VALID_APPOINTMENT,
      undefined,
      Object.assign(new Error('Synthetic read failure.'), { code: 14 })
    );
    Object.assign(stored, { appointmentStatus: 'confirmed', attempts: 30 });
    await processor.processDue(NOW, 1);
    expect(stored).toMatchObject({
      status: 'pending',
      attempts: 31,
      needsOperator: true
    });
  });

  it.each([
    { ...VALID_APPOINTMENT, status: LEAK },
    { ...VALID_APPOINTMENT, startsAt: LEAK },
    { ...VALID_APPOINTMENT, slotId: undefined },
    { ...VALID_APPOINTMENT, bookingKind: { leak: LEAK } },
    { ...VALID_APPOINTMENT, schemaVersion: 9 }
  ])(
    'dead-letters the job of an unreadable appointment without projecting',
    async (appointment) => {
      const { processor, stored, calendar } = setup(appointment);
      await expect(processor.processDue(NOW, 1)).resolves.toEqual({
        claimed: 1,
        completed: 0,
        retried: 0,
        deadLettered: 1
      });
      expect(calendar.project).not.toHaveBeenCalled();
      expect(stored['status']).toBe('dead_letter');
      expect(JSON.stringify(stored)).not.toContain(LEAK);
    }
  );

  // A cancelled booking keeps its event (CALENDAR-KEEP-EVENTS-2026-12-15), so
  // rewriting it needs a readable record like any other update. Removal of a
  // deleted record, which needs only the event id, is covered in
  // outbox-processor.keep-events.test.ts.
  it('dead-letters the job of an unreadable cancelled appointment without writing', async () => {
    const { processor, calendar } = setup({
      ...VALID_APPOINTMENT,
      status: 'cancelled',
      slotId: undefined
    });
    await expect(processor.processDue(NOW, 1)).resolves.toMatchObject({
      completed: 0,
      deadLettered: 1
    });
    expect(calendar.project).not.toHaveBeenCalled();
  });

  it('leaves a job that became unreadable mid-attempt unsettled', async () => {
    const { processor, stored, update } = setup(VALID_APPOINTMENT, (job) => {
      job['attempts'] = LEAK;
    });
    await expect(processor.processDue(NOW, 1)).resolves.toMatchObject({
      claimed: 1,
      completed: 0,
      deadLettered: 0
    });
    // Only the claim wrote; the settlement refused to touch the unreadable job.
    expect(update).toHaveBeenCalledOnce();
    expect(stored['status']).toBe('in_progress');
  });
});
