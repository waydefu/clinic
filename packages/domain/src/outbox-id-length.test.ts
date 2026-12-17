import { describe, expect, it } from 'vitest';

import {
  outboxFor,
  planReschedule,
  type AppointmentSnapshot,
  type CalendarProjectionStatus
} from './appointment-transition.js';
import { planArrivalCorrection } from './arrival-correction.js';
import { planNoShowCorrection } from './no-show-correction.js';
import { planBooking, type SlotSnapshot } from './booking-transaction.js';
import { planRetentionCalendarProjections } from './business-delivery-retention.js';
import { planFollowUpProjection } from './follow-up.js';
import { parseOutboxSnapshot } from './outbox.js';

// Production-shaped ids: opaqueBookingId = 32 hex, slot_YYYYMMDD_HHMM, SHA-256 recordId.
const APPT = 'a1'.repeat(16);
const RECORD = 'b'.repeat(64);
const AT = '2029-12-15T09:00:00.000Z';
const audit = {
  actorId: 'actor_front_desk_001',
  actorRole: 'test_front_desk',
  correlationId: 'corr_001',
  source: 'api' as const,
  reasonCode: null,
  policyVersion: null
};
const idempotency = {
  actorId: audit.actorId,
  scope: `appointment:${APPT}:reschedule`,
  requestHash: 'a'.repeat(64),
  recordId: RECORD
};
const slot = (id: string): SlotSnapshot => ({
  id,
  kind: 'initial',
  startsAt: '2030-01-02T04:30:00.000Z'
});

// The job must be readable by the worker and deterministic across replays.
const expectReadable = (job: { readonly id: string }) => {
  expect(job.id.length).toBeLessThanOrEqual(128);
  expect(parseOutboxSnapshot(job.id, job).id).toBe(job.id);
};

describe('outbox job ids at production id lengths', () => {
  it('planNoShowCorrection is readable and is not the first job', () => {
    const job = planNoShowCorrection(
      {
        appointmentId: APPT,
        restoreTo: 'confirmed',
        audit: { ...audit, reasonCode: 'no_show_staff_error' },
        requestedAt: AT,
        idempotency
      },
      {
        id: APPT,
        slotId: 'slot_20291215_1200',
        patientId: 'patient_001',
        bookingKind: 'initial',
        status: 'no_show',
        startsAt: '2029-12-15T04:00:00.000Z'
      },
      { id: 'slot_20291215_1200', kind: 'initial' },
      { activeAppointmentIds: [], updatedAt: AT }
    ).outboxJob;
    expectReadable(job);
    expect(job.id).not.toContain('_confirmed_');
  });

  it('planArrivalCorrection is readable', () => {
    const startsAt = '2029-12-15T04:00:00.000Z';
    expectReadable(
      planArrivalCorrection(
        {
          appointmentId: APPT,
          audit: { ...audit, reasonCode: 'arrival_wrong_patient' },
          requestedAt: AT,
          idempotency
        },
        {
          id: APPT,
          slotId: 'slot_20291215_1200',
          patientId: 'patient_001',
          bookingKind: 'initial',
          status: 'arrived',
          startsAt
        }
      ).outboxJob
    );
  });

  it('planReschedule is readable and replay-stable', () => {
    const appointment: AppointmentSnapshot = {
      id: APPT,
      slotId: 'slot_20300102_1200',
      patientId: 'patient_001',
      bookingKind: 'initial',
      status: 'confirmed'
    };
    const run = () =>
      planReschedule(
        {
          appointmentId: APPT,
          targetSlotId: 'slot_20300102_1230',
          audit,
          requestedAt: AT,
          idempotency
        },
        appointment,
        slot('slot_20300102_1230'),
        { activeAppointmentIds: [APPT], updatedAt: AT }
      );
    expectReadable(run().outboxJob);
    expect(run().outboxJob.id).toBe(run().outboxJob.id);
    expect(run().outboxJob.id).not.toBe(
      outboxFor(APPT, 'confirmed', AT, 'c', 'd', RECORD).id
    );
  });

  it('outboxFor (transition, deletion, no-show) covers every status', () => {
    const statuses: CalendarProjectionStatus[] = [
      'confirmed',
      'arrived',
      'cancellation_requested',
      'cancelled',
      'completed',
      'no_show',
      'deleted'
    ];
    for (const s of statuses) {
      expectReadable(outboxFor(APPT, s, AT, 'c', 'd', RECORD));
    }
  });

  it('planBooking confirmed job', () => {
    const plan = planBooking(
      {
        appointmentId: APPT,
        slotId: 'slot_20300102_1200',
        patientId: 'patient_001',
        bookingKind: 'initial',
        itemId: 'service_snoring',
        audit,
        requestedAt: AT,
        idempotency: { ...idempotency, scope: 'appointment:create' }
      },
      slot('slot_20300102_1200'),
      undefined
    );
    expectReadable(plan.outboxJob);
  });

  it('planFollowUpProjection (longest decision)', () => {
    expectReadable(
      planFollowUpProjection({
        sourceAppointmentId: APPT,
        status: 'follow_up_required',
        requestedAt: AT,
        correlationId: 'c',
        causationId: 'd',
        occurrence: `not_required_${RECORD}`
      })
    );
  });

  it('retention projections (every operation)', () => {
    for (const operation of [
      'archive',
      'restore',
      'permanent_delete'
    ] as const) {
      const jobs = planRetentionCalendarProjections({
        operation,
        requestId: RECORD,
        at: AT,
        archivedAt: AT,
        appointments: [
          {
            id: APPT,
            status: 'confirmed',
            startsAt: '2030-01-02T04:30:00.000Z'
          }
        ],
        followUps: [
          {
            appointmentId: APPT,
            decision: 'required',
            dueAt: '2030-02-01T04:30:00.000Z'
          }
        ]
      });
      expect(jobs.length).toBeGreaterThan(0);
      jobs.forEach(expectReadable);
    }
  });
});

describe('write-side outbox id guard', () => {
  it('rejects an over-long id at planning time instead of dead-lettering later', () => {
    const longId = 'a'.repeat(128);
    expect(() => outboxFor(longId, 'confirmed', AT, 'c', 'd', RECORD)).toThrow(
      expect.objectContaining({ code: 'INVALID_VALUE' })
    );
    expect(() =>
      planFollowUpProjection({
        sourceAppointmentId: longId,
        status: 'follow_up_required',
        requestedAt: AT,
        correlationId: 'c',
        causationId: 'd',
        occurrence: 'required_x'
      })
    ).toThrow(expect.objectContaining({ code: 'INVALID_VALUE' }));
  });

  it('planReschedule throws for a 128-char appointment id', () => {
    const longId = 'a'.repeat(128);
    expect(() =>
      planReschedule(
        {
          appointmentId: longId,
          targetSlotId: 'slot_20300102_1230',
          audit,
          requestedAt: AT,
          idempotency
        },
        {
          id: longId,
          slotId: 'slot_20300102_1200',
          patientId: 'patient_001',
          bookingKind: 'initial',
          status: 'confirmed'
        },
        slot('slot_20300102_1230'),
        { activeAppointmentIds: [longId], updatedAt: AT }
      )
    ).toThrow(expect.objectContaining({ code: 'INVALID_VALUE' }));
  });
});
