import { describe, expect, it } from 'vitest';

import { FirestoreCalendarPilotRepository } from './calendar-pilot.repository.js';

// 合成預約建立被拒時，409 要帶 reason（假 Firestore，不需 Emulator）。
const NOW = '2026-09-06T08:00:00.000Z';
const START = '2026-09-10T05:00:00.000Z';
const CONFIGURATION = {
  activeSourceId: 'calendar_source_primary',
  version: 1,
  expiresAt: '2026-12-31T04:51:37Z',
  health: 'healthy',
  lastSuccessfulSyncAt: NOW,
  nextScheduledSyncAt: '2026-09-06T08:05:00.000Z',
  inboundEnabled: true,
  outboundEnabled: true
};

function repositoryWith(options: {
  readonly guardRecordId?: string;
  readonly blocks?: Array<Record<string, unknown>>;
}) {
  const snapshot = (name: string, id: string) => {
    if (name === 'calendar_pilot_configuration')
      return { exists: true, id, data: () => CONFIGURATION };
    if (name === 'calendar_pilot_patients')
      return { exists: true, id, data: () => ({ enabled: true }) };
    if (name === 'calendar_pilot_patient_guards' && options.guardRecordId)
      return {
        exists: true,
        id,
        data: () => ({ recordId: options.guardRecordId })
      };
    return { exists: false, id, data: () => undefined };
  };
  const ref = (name: string, id = 'doc') => {
    const query: Record<string, unknown> = { name, id };
    query['where'] = () => query;
    query['limit'] = () => query;
    query['doc'] = (next: string) => ref(name, next);
    return query;
  };
  const db = {
    collection: (name: string) => ref(name),
    runTransaction: (run: (tx: unknown) => Promise<unknown>) =>
      run({
        get: (target: { name: string; id: string; where?: unknown }) => {
          if (target.name === 'calendar_pilot_availability_blocks')
            return {
              docs: (options.blocks ?? []).map((data, index) => ({
                id: `block_${index}`,
                exists: true,
                data: () => data
              }))
            };
          if (target.name === 'calendar_pilot_mirrors') return { docs: [] };
          return snapshot(target.name, target.id);
        },
        set: () => undefined,
        create: () => undefined,
        update: () => undefined,
        delete: () => undefined
      })
  };
  return new FirestoreCalendarPilotRepository(db as never);
}

const command = {
  idempotencyKey: 'conflict_reason_1',
  expectedVersion: 0 as const,
  patientCode: 'A01',
  bookingKind: 'initial' as const,
  serviceId: 'service_snoring' as const,
  startsAt: START,
  actorId: 'actor_reason_probe',
  occurredAt: NOW
};

describe('synthetic appointment refusals carry a stable reason', () => {
  it('names a patient that already holds another appointment', async () => {
    await expect(
      repositoryWith({
        guardRecordId: 'other_record'
      }).createSyntheticAppointment(command)
    ).rejects.toMatchObject({ reason: 'SYNTHETIC_PATIENT_ALREADY_BOOKED' });
  });

  it('names an overlapping slot as taken', async () => {
    await expect(
      repositoryWith({
        blocks: [
          {
            kind: 'appointment',
            bookingKind: 'initial',
            startsAt: START,
            endsAt: '2026-09-10T05:30:00.000Z'
          }
        ]
      }).createSyntheticAppointment(command)
    ).rejects.toMatchObject({ reason: 'SLOT_TAKEN' });
  });
});
