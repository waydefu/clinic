import type { Firestore } from 'firebase-admin/firestore';
import { describe, expect, it, vi } from 'vitest';

import { DomainError } from '@beauessence/domain';

import {
  assertFollowUpBookable,
  followUpConsumedByCompletion,
  isLiveFollowUp,
  FirestorePatientDirectory,
  InMemoryPatientDirectory,
  opaqueLookupIdentity,
  opaqueLookupPhoneIdentity,
  PATIENT_COLLECTIONS,
  toListRecord
} from './patient-directory.js';

const INTAKE = {
  name: '合成患者甲',
  phone: '0900-000-001',
  birthDate: '--01-15',
  nationality: 'domestic' as const,
  privacyConsent: true as const
};

describe('reuse with newly discovered archived identity candidates', () => {
  it.each([undefined, true])(
    'marks an active match and retains both previous and new private refs (previous flag %s)',
    async (previousFlag) => {
      const activeRef = { id: 'patient_active_synthetic' };
      const active = {
        name: INTAKE.name,
        phoneDigits: '0900000001',
        birthMonthDay: INTAKE.birthDate,
        pendingArchivedPatientIds: ['patient_archived_previous'],
        ...(previousFlag === undefined
          ? {}
          : { identityReviewRequired: previousFlag })
      };
      const archived = {
        name: '合成舊紀錄',
        archivedAt: '2029-12-10T00:00:00.000Z'
      };
      const update = vi.fn();
      const transaction = {
        get: vi.fn(() =>
          Promise.resolve({
            data: () => ({
              patientIds: [activeRef.id, 'patient_archived_synthetic']
            })
          })
        ),
        getAll: vi.fn(() =>
          Promise.resolve([
            {
              id: activeRef.id,
              ref: activeRef,
              exists: true,
              data: () => active
            },
            {
              id: 'patient_archived_synthetic',
              ref: { id: 'patient_archived_synthetic' },
              exists: true,
              data: () => archived
            }
          ])
        ),
        update
      };
      const db = {
        collection: vi.fn(() => ({ doc: (id: string) => ({ id }) }))
      } as unknown as Firestore;
      const plan = await new FirestorePatientDirectory(db).planIntakeWithin(
        transaction as unknown as Parameters<
          FirestorePatientDirectory['planIntakeWithin']
        >[0],
        INTAKE,
        '2030-01-01T00:00:00.000Z',
        () => {
          throw new Error('must reuse the existing active record');
        }
      );
      expect(plan.patientId).toBe(activeRef.id);
      expect(plan).toHaveProperty('identityReviewRequired', true);
      expect(update).not.toHaveBeenCalled();
      plan.apply();
      expect(update).toHaveBeenCalledExactlyOnceWith(activeRef, {
        identityReviewRequired: true,
        pendingArchivedPatientIds: [
          'patient_archived_previous',
          'patient_archived_synthetic'
        ],
        updatedAt: '2030-01-01T00:00:00.000Z'
      });
      expect(archived).toEqual({
        name: '合成舊紀錄',
        archivedAt: '2029-12-10T00:00:00.000Z'
      });
    }
  );
});

describe.each(['firestore', 'memory'] as const)(
  'return lookup UTC admission (%s)',
  (adapter) => {
    const NOW = '2028-02-29T00:00:00.123456789Z';
    const invalidTimes = [
      '2026-02-30T00:00:00Z',
      '2026-01-01T24:00:00Z',
      '2026-01-01T00:00:00',
      '2026-01-01T08:00:00+08:00',
      'Jan 1 2026 GMT'
    ];

    function setup(
      startsAt = NOW,
      status: 'confirmed' | 'cancelled' | 'completed' | 'no_show' = 'confirmed',
      options: {
        required?: boolean;
        owner?: string;
        bookingKind?: 'initial' | 'follow_up';
        source?: string;
        sourceOwner?: string;
        sourceDueAt?: string;
        pointer?: string;
      } = {}
    ) {
      const patientId = 'synthetic_patient';
      const appointment = {
        appointmentId: 'synthetic_appointment',
        patientId: options.owner ?? patientId,
        slotId: 'synthetic_slot',
        bookingKind: options.bookingKind ?? ('follow_up' as const),
        status,
        startsAt
      };
      const followUp = {
        required: options.required ?? true,
        activeFollowUpAppointmentId:
          options.pointer ?? appointment.appointmentId,
        ...(options.source === undefined
          ? {}
          : { sourceAppointmentId: options.source })
      };
      const source =
        options.sourceOwner === undefined || options.source === undefined
          ? undefined
          : {
              appointmentId: options.source,
              patientId: options.sourceOwner,
              slotId: 'synthetic_source_slot',
              bookingKind: 'initial' as const,
              status: 'completed' as const,
              startsAt: NOW,
              ...(options.sourceDueAt === undefined
                ? {}
                : adapter === 'memory'
                  ? {
                      followUp: {
                        decision: 'required' as const,
                        dueAt: options.sourceDueAt
                      }
                    }
                  : { followUpDueAt: options.sourceDueAt })
            };
      const allocateId = vi.fn(() => 'synthetic_session');
      if (adapter === 'memory') {
        const directory = new InMemoryPatientDirectory();
        directory.lookup.set(
          opaqueLookupIdentity(INTAKE.phone, INTAKE.birthDate),
          [patientId]
        );
        directory.patients.set(patientId, { name: INTAKE.name });
        directory.followUp.set(patientId, followUp);
        directory.appointments.push(appointment);
        if (source !== undefined) directory.appointments.push(source);
        return {
          directory,
          allocateId,
          reads: vi.spyOn(directory.lookup, 'get'),
          sessionReads: vi.spyOn(directory.sessions, 'get'),
          sessionCount: () => directory.sessions.size,
          writeData: () => directory.sessions.get('rs_synthetic_session')
        };
      }
      const values = new Map<string, Record<string, unknown>>([
        [PATIENT_COLLECTIONS.lookupIndex, { patientIds: [patientId] }],
        [PATIENT_COLLECTIONS.patients, { name: INTAKE.name }],
        [PATIENT_COLLECTIONS.followUpState, followUp],
        ['appointments', appointment]
      ]);
      const writes: Record<string, unknown>[] = [];
      const collection = vi.fn((name: string) => ({
        doc: vi.fn((id: string) => ({
          get: () => {
            const value =
              name === 'appointments' && id !== appointment.appointmentId
                ? id === source?.appointmentId
                  ? source
                  : undefined
                : values.get(name);
            return Promise.resolve({
              exists: value !== undefined,
              data: () => value
            });
          },
          create: (data: Record<string, unknown>) => {
            writes.push(data);
            values.set(name, data);
            return Promise.resolve();
          }
        }))
      }));
      return {
        directory: new FirestorePatientDirectory({
          collection
        } as unknown as Firestore),
        allocateId,
        reads: collection,
        sessionReads: collection,
        sessionCount: () => writes.length,
        writeData: () => writes[0]
      };
    }

    it('source owner fence denies foreign source even when active visit is same-patient', async () => {
      const fixture = setup(NOW, 'confirmed', {
        source: 'synthetic_other_source',
        sourceOwner: 'synthetic_other_patient'
      });
      await expect(
        fixture.directory.lookupReturn(
          INTAKE.phone,
          INTAKE.birthDate,
          NOW,
          fixture.allocateId
        )
      ).resolves.toBeUndefined();
      expect(fixture.sessionCount()).toBe(0);
      expect(fixture.allocateId).not.toHaveBeenCalled();
    });

    it('source owner fence preserves an absent historical source', async () => {
      const fixture = setup(NOW, 'confirmed', {
        source: 'synthetic_historical_source'
      });
      await expect(
        fixture.directory.lookupReturn(
          INTAKE.phone,
          INTAKE.birthDate,
          NOW,
          fixture.allocateId
        )
      ).resolves.toMatchObject({
        outcome: 'existing',
        appointmentId: 'synthetic_appointment'
      });
      expect(fixture.sessionCount()).toBe(1);
    });

    it('return lookup effective state permits management of an active visit even after not_required', async () => {
      const fixture = setup(NOW, 'confirmed', { required: false });
      await expect(
        fixture.directory.lookupReturn(
          INTAKE.phone,
          INTAKE.birthDate,
          NOW,
          fixture.allocateId
        )
      ).resolves.toMatchObject({
        outcome: 'existing',
        appointmentId: 'synthetic_appointment',
        startsAt: NOW
      });
      expect(fixture.sessionCount()).toBe(1);
    });

    it.each([
      ['confirmed', { owner: 'synthetic_other_patient' }],
      ['confirmed', { bookingKind: 'initial' }],
      ['confirmed', { pointer: 'invalid/path' }],
      ['completed', { source: 'synthetic_previous_source' }],
      ['cancelled', { required: false }]
    ] as const)(
      'return lookup effective state denies invalid or used entitlement (%s %j)',
      async (status, options) => {
        const fixture = setup(NOW, status, options);
        await expect(
          fixture.directory.lookupReturn(
            INTAKE.phone,
            INTAKE.birthDate,
            NOW,
            fixture.allocateId
          )
        ).resolves.toBeUndefined();
        expect(fixture.sessionCount()).toBe(0);
        expect(fixture.allocateId).not.toHaveBeenCalled();
      }
    );

    it.each(['completed', 'no_show', 'cancelled'] as const)(
      'return lookup effective state permits a new round after %s',
      async (status) => {
        const fixture = setup(NOW, status, { source: 'synthetic_appointment' });
        await expect(
          fixture.directory.lookupReturn(
            INTAKE.phone,
            INTAKE.birthDate,
            NOW,
            fixture.allocateId
          )
        ).resolves.toMatchObject({ outcome: 'schedule' });
        expect(fixture.sessionCount()).toBe(1);
      }
    );

    it.each(invalidTimes)(
      'rejects clock %s before patient access',
      async (now) => {
        const fixture = setup();
        await expect(
          fixture.directory.lookupReturn(
            INTAKE.phone,
            INTAKE.birthDate,
            now,
            fixture.allocateId
          )
        ).rejects.toBeInstanceOf(DomainError);
        expect(fixture.reads).not.toHaveBeenCalled();
        expect(fixture.allocateId).not.toHaveBeenCalled();
        expect(fixture.sessionCount()).toBe(0);
      }
    );

    it.each(invalidTimes)(
      'rejects stored startsAt %s before session creation',
      async (startsAt) => {
        const fixture = setup(startsAt);
        await expect(
          fixture.directory.lookupReturn(
            INTAKE.phone,
            INTAKE.birthDate,
            NOW,
            fixture.allocateId
          )
        ).rejects.toBeInstanceOf(DomainError);
        expect(fixture.allocateId).not.toHaveBeenCalled();
        expect(fixture.sessionCount()).toBe(0);
      }
    );

    it.each(invalidTimes)(
      'rejects a return-session clock %s before session access',
      async (now) => {
        const fixture = setup();
        await expect(
          fixture.directory.readReturnSession('rs_synthetic_session', now)
        ).rejects.toBeInstanceOf(DomainError);
        expect(fixture.sessionReads).not.toHaveBeenCalled();
      }
    );

    it.each([...invalidTimes, '2030-02-30T00:00:00Z', 'not-a-time'])(
      'does not release an identity for malformed stored expiry %s',
      async (expiresAt) => {
        const fixture = setup();
        const session = await fixture.directory.lookupReturn(
          INTAKE.phone,
          INTAKE.birthDate,
          NOW,
          fixture.allocateId
        );
        if (session === undefined) throw new Error('Missing synthetic session');
        const stored = fixture.writeData();
        if (stored === undefined)
          throw new Error('Missing synthetic session row');
        stored['expiresAt'] = expiresAt;
        fixture.sessionReads.mockClear();
        await expect(
          fixture.directory.readReturnSession(session.sessionId, NOW)
        ).resolves.toBeUndefined();
        expect(fixture.sessionReads).toHaveBeenCalledTimes(1);
        expect(stored['expiresAt']).toBe(expiresAt);
      }
    );

    it.each([
      ['2028-02-29T00:00:00.500Z', '2028-02-29T00:00:00Z', true],
      ['2028-02-29T00:00:00Z', '2028-02-29T00:00:00.001Z', false],
      ['2028-02-29T00:00:00Z', '2028-02-29T00:00:00.000Z', false],
      ['2028-02-29T00:00:00.000Z', '2028-02-29T00:00:00Z', false],
      ['2028-02-29T00:00:00.100Z', '2028-02-29T00:00:00.100000000Z', false],
      ['2028-02-29T00:00:00.100000000Z', '2028-02-29T00:00:00.100Z', false],
      [
        '2028-02-29T00:00:00.125000000Z',
        '2028-02-29T00:00:00.124999999Z',
        true
      ],
      [
        '2028-02-29T00:00:00.100000001Z',
        '2028-02-29T00:00:00.100000000Z',
        true
      ],
      [
        '2028-02-29T00:00:00.100000000Z',
        '2028-02-29T00:00:00.100000001Z',
        false
      ],
      [
        '2028-02-29T00:00:00.1000000010Z',
        '2028-02-29T00:00:00.100000001Z',
        false
      ]
    ] as const)(
      'compares expiry %s against %s chronologically (active=%s)',
      async (expiresAt, nowUtc, active) => {
        const fixture = setup();
        const session = await fixture.directory.lookupReturn(
          INTAKE.phone,
          INTAKE.birthDate,
          NOW,
          fixture.allocateId
        );
        if (session === undefined) throw new Error('Missing synthetic session');
        const stored = fixture.writeData();
        if (stored === undefined)
          throw new Error('Missing synthetic session row');
        stored['expiresAt'] = expiresAt;
        await expect(
          fixture.directory.readReturnSession(session.sessionId, nowUtc)
        ).resolves.toBe(active ? 'synthetic_patient' : undefined);
        expect(stored['expiresAt']).toBe(expiresAt);
      }
    );

    it('does not leave a session behind when stored time cannot be parsed', async () => {
      const fixture = setup('not-a-time');
      await expect(
        fixture.directory.lookupReturn(
          INTAKE.phone,
          INTAKE.birthDate,
          NOW,
          fixture.allocateId
        )
      ).rejects.toThrow();
      expect(fixture.sessionCount()).toBe(0);
      expect(fixture.allocateId).not.toHaveBeenCalled();
    });

    it.each(['2028-02-29T00:00:00Z', '2028-02-29T00:00:00.123Z', NOW])(
      'preserves valid UTC precision %s and existing durations',
      async (now) => {
        const fixture = setup(now);
        const result = await fixture.directory.lookupReturn(
          INTAKE.phone,
          INTAKE.birthDate,
          now,
          fixture.allocateId
        );
        expect(result).toEqual({
          sessionId: 'rs_synthetic_session',
          expiresAt: new Date(Date.parse(now) + 15 * 60_000).toISOString(),
          outcome: 'existing',
          maskedName: '合○',
          appointmentId: 'synthetic_appointment',
          startsAt: now,
          endsAt: new Date(Date.parse(now) + 30 * 60_000).toISOString(),
          patientId: 'synthetic_patient'
        });
        expect(fixture.allocateId).toHaveBeenCalledOnce();
        expect(fixture.sessionCount()).toBe(1);
        expect(fixture.writeData()).toMatchObject({
          patientId: 'synthetic_patient',
          expiresAt: result?.expiresAt
        });
        if (adapter === 'firestore')
          expect(fixture.writeData()).toHaveProperty('createdAt', now);
      }
    );

    it('uses the slot duration across the UTC day boundary', async () => {
      const start = '2028-02-29T23:45:00.000Z';
      const fixture = setup(start);
      const result = await fixture.directory.lookupReturn(
        INTAKE.phone,
        INTAKE.birthDate,
        NOW,
        fixture.allocateId
      );
      expect(result).toMatchObject({
        outcome: 'existing',
        startsAt: start,
        endsAt: '2028-03-01T00:15:00.000Z'
      });
    });

    it.each([
      ['short', INTAKE.birthDate],
      [INTAKE.phone, '1990-01-15']
    ])('preserves identifier denial for %s / %s', async (phone, birthDate) => {
      const fixture = setup();
      await expect(
        fixture.directory.lookupReturn(
          phone,
          birthDate,
          'not-a-time',
          fixture.allocateId
        )
      ).resolves.toBeUndefined();
      expect(fixture.reads).not.toHaveBeenCalled();
      expect(fixture.allocateId).not.toHaveBeenCalled();
      expect(fixture.sessionCount()).toBe(0);
    });

    it('returns a masked name, never the full name, and the source due date', async () => {
      const dueAt = '2030-01-02T04:15:00.000Z';
      const fixture = setup('not-a-time', 'cancelled', {
        source: 'synthetic_source',
        sourceOwner: 'synthetic_patient',
        sourceDueAt: dueAt
      });
      const result = await fixture.directory.lookupReturn(
        INTAKE.phone,
        INTAKE.birthDate,
        NOW,
        fixture.allocateId
      );
      expect(result).toMatchObject({
        outcome: 'schedule',
        maskedName: '合○',
        followUpDueAt: dueAt
      });
      expect(JSON.stringify(result)).not.toContain(INTAKE.name);
    });

    it.each(['not-a-timestamp', undefined])(
      'omits followUpDueAt for source due date %s',
      async (sourceDueAt) => {
        const fixture = setup('not-a-time', 'cancelled', {
          source: 'synthetic_source',
          sourceOwner: 'synthetic_patient',
          ...(sourceDueAt === undefined ? {} : { sourceDueAt })
        });
        const result = await fixture.directory.lookupReturn(
          INTAKE.phone,
          INTAKE.birthDate,
          NOW,
          fixture.allocateId
        );
        expect(result).toHaveProperty('maskedName');
        expect(result).not.toHaveProperty('followUpDueAt');
      }
    );

    it('omits followUpDueAt when the source row is gone', async () => {
      const fixture = setup('not-a-time', 'cancelled', {
        source: 'synthetic_gone'
      });
      const result = await fixture.directory.lookupReturn(
        INTAKE.phone,
        INTAKE.birthDate,
        NOW,
        fixture.allocateId
      );
      expect(result?.outcome).toBe('schedule');
      expect(result).not.toHaveProperty('followUpDueAt');
    });

    it('keeps a cancelled follow-up on the scheduling path', async () => {
      const fixture = setup('not-a-time', 'cancelled');
      const result = await fixture.directory.lookupReturn(
        INTAKE.phone,
        INTAKE.birthDate,
        NOW,
        fixture.allocateId
      );
      expect(result).toMatchObject({
        outcome: 'schedule',
        patientId: 'synthetic_patient'
      });
      expect(result).not.toHaveProperty('startsAt');
      expect(fixture.sessionCount()).toBe(1);
    });
  }
);

describe('opaque lookup identity', () => {
  it('is stable across phone punctuation and is not the raw phone number', () => {
    expect(opaqueLookupIdentity('0900000001', '--01-15')).toBe(
      'rlk2_419cef9b92f07cec89263a4bda9dfa10'
    );
    expect(opaqueLookupIdentity('0900-000-001', '--01-15')).toBe(
      opaqueLookupIdentity('0900000001', '--01-15')
    );
    expect(opaqueLookupIdentity('0900000001', '--01-15')).not.toMatch(/0900/);
  });

  it('keys the phone-only rate-limit bucket by normalised phone, not birth date', () => {
    const key = opaqueLookupPhoneIdentity('0900000001');
    expect(key).toMatch(/^rlp1_[0-9a-f]{32}$/);
    expect(opaqueLookupPhoneIdentity('0900-000-001')).toBe(key);
    expect(opaqueLookupPhoneIdentity('0900000002')).not.toBe(key);
    expect(key).not.toBe(opaqueLookupIdentity('0900000001', '--01-15'));
    expect(key).not.toMatch(/0900/);
  });
});

describe('phone + month-day identity (BOOKING-MINIMIZATION-2026-09-22)', () => {
  const NOW = '2026-09-28T04:00:00.000Z';

  it('refuses a different name on the same phone and month-day instead of merging', async () => {
    const directory = new InMemoryPatientDirectory();
    await directory.resolveFromIntake(INTAKE, NOW, () => 'patient_001');
    await expect(
      directory.resolveFromIntake(
        { ...INTAKE, name: '合成患者乙' },
        NOW,
        () => 'patient_002'
      )
    ).rejects.toMatchObject({ code: 'PATIENT_IDENTITY_AMBIGUOUS' });
    expect(directory.createdPatientCount).toBe(1);
  });

  it('refuses when the index already holds more than one candidate, whatever the name', async () => {
    const directory = new InMemoryPatientDirectory();
    const key = opaqueLookupIdentity(INTAKE.phone, INTAKE.birthDate);
    directory.lookup.set(key, ['patient_001', 'patient_002']);
    directory.patients.set('patient_001', { name: INTAKE.name });
    directory.patients.set('patient_002', { name: '合成患者乙' });
    await expect(
      directory.resolveFromIntake(INTAKE, NOW, () => 'patient_003')
    ).rejects.toMatchObject({ code: 'PATIENT_IDENTITY_AMBIGUOUS' });
  });

  it('ignores archived candidates and preserves their IDs when creating a replacement', async () => {
    const directory = new InMemoryPatientDirectory();
    const key = opaqueLookupIdentity(INTAKE.phone, INTAKE.birthDate);
    directory.lookup.set(key, ['patient_archived']);
    directory.patients.set('patient_archived', {
      name: INTAKE.name,
      archivedAt: '2030-10-01T00:00:00.000Z'
    });

    await expect(
      directory.resolveFromIntake(INTAKE, NOW, () => 'patient_replacement')
    ).resolves.toBe('patient_replacement');
    expect(directory.lookup.get(key)).toEqual([
      'patient_archived',
      'patient_replacement'
    ]);
  });

  it('answers a return lookup with several candidates exactly like a miss', async () => {
    const directory = new InMemoryPatientDirectory();
    const key = opaqueLookupIdentity(INTAKE.phone, INTAKE.birthDate);
    directory.lookup.set(key, ['patient_001', 'patient_002']);
    for (const id of ['patient_001', 'patient_002']) {
      directory.patients.set(id, { name: INTAKE.name });
      directory.followUp.set(id, { required: true });
    }
    await expect(
      directory.lookupReturn('0900000001', '--01-15', NOW, () => 'session')
    ).resolves.toBeUndefined();
    expect(directory.sessions.size).toBe(0);
  });

  it('treats a full birth date as a miss rather than parsing a year', async () => {
    const directory = new InMemoryPatientDirectory();
    await directory.resolveFromIntake(INTAKE, NOW, () => 'patient_001');
    directory.followUp.set('patient_001', { required: true });
    await expect(
      directory.lookupReturn('0900000001', '1990-01-15', NOW, () => 'session')
    ).resolves.toBeUndefined();
  });

  it('rejects an intake that still carries a year', async () => {
    const directory = new InMemoryPatientDirectory();
    await expect(
      directory.resolveFromIntake(
        { ...INTAKE, birthDate: '1990-01-15' },
        NOW,
        () => 'patient_001'
      )
    ).rejects.toBeInstanceOf(DomainError);
  });
});

describe('InMemoryPatientDirectory', () => {
  it('reuses a patient and withholds lookup unless follow-up is entitled', async () => {
    const directory = new InMemoryPatientDirectory();
    const first = await directory.resolveFromIntake(
      INTAKE,
      '2026-07-23T14:30:00.000Z',
      () => 'patient_001'
    );
    const second = await directory.resolveFromIntake(
      INTAKE,
      '2026-07-23T14:30:00.000Z',
      () => 'patient_002'
    );
    expect(first).toBe('patient_001');
    expect(second).toBe('patient_001');
    expect(directory.createdPatientCount).toBe(1);
    await expect(
      directory.lookupReturn(
        '0900000001',
        '--01-15',
        '2026-07-23T14:30:00.000Z',
        () => 'session'
      )
    ).resolves.toBeUndefined();
    directory.followUp.set('patient_001', { required: true });
    await expect(
      directory.lookupReturn(
        '0900000001',
        '--01-15',
        '2026-07-23T14:30:00.000Z',
        () => 'session'
      )
    ).resolves.toMatchObject({ outcome: 'schedule', patientId: 'patient_001' });
    directory.followUp.set('patient_001', {
      required: false,
      activeFollowUpAppointmentId: 'appointment_follow_stale'
    });
    await expect(
      directory.lookupReturn(
        '0900000001',
        '--01-15',
        '2026-07-23T14:30:00.000Z',
        () => 'session'
      )
    ).resolves.toBeUndefined();
  });

  it('does not resolve or continue a return session for an archived patient', async () => {
    const directory = new InMemoryPatientDirectory();
    await directory.resolveFromIntake(
      INTAKE,
      '2026-07-23T14:30:00.000Z',
      () => 'patient_001'
    );
    directory.followUp.set('patient_001', { required: true });
    directory.patients.set('patient_001', {
      ...directory.patients.get('patient_001')!,
      archivedAt: '2030-10-01T00:00:00.000Z'
    });
    directory.sessions.set('session_ret_archived', {
      patientId: 'patient_001',
      expiresAt: '2030-10-20T00:15:00.000Z'
    });

    await expect(
      directory.lookupReturn(
        '0900000001',
        '--01-15',
        '2030-10-20T00:00:00.000Z',
        () => 'unused'
      )
    ).resolves.toBeUndefined();
    await expect(
      directory.readReturnSession(
        'session_ret_archived',
        '2030-10-20T00:00:00.000Z'
      )
    ).resolves.toBeUndefined();
  });

  it('returns existing when an active follow-up appointment is already reserved', async () => {
    const directory = new InMemoryPatientDirectory();
    await directory.resolveFromIntake(
      INTAKE,
      '2026-07-23T14:30:00.000Z',
      () => 'patient_001'
    );
    directory.followUp.set('patient_001', {
      required: true,
      activeFollowUpAppointmentId: 'appointment_follow_001'
    });
    directory.appointments.push({
      appointmentId: 'appointment_follow_001',
      patientId: 'patient_001',
      slotId: 'slot_follow_001',
      bookingKind: 'follow_up',
      status: 'confirmed',
      startsAt: '2026-08-01T04:15:00.000Z'
    });
    await expect(
      directory.lookupReturn(
        '0900000001',
        '--01-15',
        '2026-07-23T14:30:00.000Z',
        () => 'session'
      )
    ).resolves.toMatchObject({
      outcome: 'existing',
      appointmentId: 'appointment_follow_001',
      startsAt: '2026-08-01T04:15:00.000Z'
    });
  });

  it.each(['cancelled', 'no_show'] as const)(
    'offers scheduling again when the active follow-up is %s',
    async (status) => {
      const directory = new InMemoryPatientDirectory();
      await directory.resolveFromIntake(
        INTAKE,
        '2026-07-23T14:30:00.000Z',
        () => 'patient_001'
      );
      directory.followUp.set('patient_001', {
        required: true,
        activeFollowUpAppointmentId: 'appointment_follow_001'
      });
      directory.appointments.push({
        appointmentId: 'appointment_follow_001',
        patientId: 'patient_001',
        slotId: 'slot_follow_001',
        bookingKind: 'follow_up',
        status,
        startsAt: '2026-08-01T04:15:00.000Z'
      });
      const result = await directory.lookupReturn(
        '0900000001',
        '--01-15',
        '2026-07-23T14:30:00.000Z',
        () => 'session'
      );
      expect(result?.outcome).toBe('schedule');
      expect(result).not.toHaveProperty('appointmentId');
    }
  );
});

// ADR-0007：清單把國籍帶給工作臺，但只放行兩個核准值。
describe('toListRecord booking source', () => {
  it('marks only a booking the server recorded as made online', () => {
    const row = { patientId: 'patient_001', slotId: 'slot_001' };
    const of = (privacyNotice: unknown) =>
      toListRecord('appointment_001', { ...row, privacyNotice });
    expect(of({ channel: 'online' })).toMatchObject({ bookedOnline: true });
    for (const other of [
      undefined,
      null,
      'online',
      { channel: 'phone' },
      { channel: 'staff_unspecified' }
    ])
      expect(of(other)).not.toHaveProperty('bookedOnline');
  });
});

describe('toListRecord intake nationality', () => {
  const row = {
    patientId: 'patient_001',
    slotId: 'slot_001',
    bookingKind: 'initial',
    status: 'confirmed',
    startsAt: '2026-09-29T04:00:00.000Z'
  };

  it('passes an approved stored value through', () => {
    expect(
      toListRecord('appointment_001', { ...row, intakeNationality: 'foreign' })
    ).toMatchObject({ intakeNationality: 'foreign' });
  });

  it('drops a missing or unapproved value instead of echoing it', () => {
    for (const data of [row, { ...row, intakeNationality: 'martian' }])
      expect(toListRecord('appointment_001', data)).not.toHaveProperty(
        'intakeNationality'
      );
  });
});

describe('staff identity-review flag', () => {
  const row = {
    patientId: 'patient_001',
    slotId: 'slot_001',
    bookingKind: 'initial',
    status: 'confirmed'
  };

  it('carries only the server-owned true flag, never archived candidate references', () => {
    const record = toListRecord('appointment_001', {
      ...row,
      identityReviewRequired: true,
      pendingArchivedPatientIds: ['patient_archived_synthetic']
    });
    expect(record).toHaveProperty('identityReviewRequired', true);
    expect(record).not.toHaveProperty('pendingArchivedPatientIds');
  });

  it.each([undefined, false, 'true', 1])(
    'does not echo a missing or malformed flag: %s',
    (identityReviewRequired) => {
      expect(
        toListRecord('appointment_001', { ...row, identityReviewRequired })
      ).not.toHaveProperty('identityReviewRequired');
    }
  );
});

describe('toListRecord booking note', () => {
  const row = {
    patientId: 'patient_001',
    slotId: 'slot_001',
    bookingKind: 'initial',
    status: 'confirmed'
  };

  it('passes a stored note of at most 120 characters', () => {
    expect(
      toListRecord('appointment_001', { ...row, patientNote: '合成備註' })
        .patientNote
    ).toBe('合成備註');
  });

  it('drops an empty, oversized or non-string note', () => {
    for (const patientNote of ['', '甲'.repeat(121), 42])
      expect(
        'patientNote' in
          toListRecord('appointment_001', { ...row, patientNote })
      ).toBe(false);
  });
});

describe('assertFollowUpBookable', () => {
  const codeOf = (run: () => unknown): string => {
    try {
      run();
    } catch (error) {
      return error instanceof DomainError ? error.code : 'NOT_A_DOMAIN_ERROR';
    }
    return 'NO_ERROR';
  };

  it('allows follow_up only for required and unscheduled entitlement', () => {
    expect(
      codeOf(() => assertFollowUpBookable({ required: true }, 'follow_up'))
    ).toBe('NO_ERROR');
    expect(codeOf(() => assertFollowUpBookable(undefined, 'initial'))).toBe(
      'NO_ERROR'
    );
    expect(codeOf(() => assertFollowUpBookable(undefined, 'follow_up'))).toBe(
      'FOLLOW_UP_NOT_ENTITLED'
    );
    expect(
      codeOf(() =>
        assertFollowUpBookable(
          {
            required: true,
            activeFollowUpAppointmentId: 'appointment_follow_001'
          },
          'follow_up'
        )
      )
    ).toBe('FOLLOW_UP_ALREADY_SCHEDULED');
  });
});

describe('patient contact storage (EXPORT-CONTACT-STORAGE-2026-09-29)', () => {
  const NOW = '2026-09-29T04:00:00.000Z';

  it('stores phone digits and month-day on a new patient, never a year', async () => {
    const directory = new InMemoryPatientDirectory();
    await directory.resolveFromIntake(INTAKE, NOW, () => 'patient_c01');
    expect(directory.patients.get('patient_c01')).toEqual({
      name: '合成患者甲',
      phoneDigits: '0900000001',
      birthMonthDay: '--01-15'
    });
  });

  it('fills contact on reuse only when it is missing', async () => {
    const directory = new InMemoryPatientDirectory();
    directory.lookup.set(opaqueLookupIdentity('0900000001', '--01-15'), [
      'patient_legacy'
    ]);
    directory.patients.set('patient_legacy', { name: '合成患者甲' });
    await directory.resolveFromIntake(INTAKE, NOW, () => 'unused');
    expect(directory.patients.get('patient_legacy')).toEqual({
      name: '合成患者甲',
      phoneDigits: '0900000001',
      birthMonthDay: '--01-15'
    });
  });

  it('never overwrites contact already stored', async () => {
    const directory = new InMemoryPatientDirectory();
    await directory.resolveFromIntake(INTAKE, NOW, () => 'patient_c02');
    const stored = directory.patients.get('patient_c02');
    directory.patients.set('patient_c02', {
      ...stored!,
      phoneDigits: '0900000999'
    });
    await directory.resolveFromIntake(INTAKE, NOW, () => 'unused');
    expect(directory.patients.get('patient_c02')?.phoneDigits).toBe(
      '0900000999'
    );
  });

  it('stores nothing when the intake is refused as ambiguous', async () => {
    const directory = new InMemoryPatientDirectory();
    await directory.resolveFromIntake(INTAKE, NOW, () => 'patient_c03');
    await expect(
      directory.resolveFromIntake(
        { ...INTAKE, name: '合成患者乙' },
        NOW,
        () => 'patient_c04'
      )
    ).rejects.toBeInstanceOf(DomainError);
    expect(directory.patients.has('patient_c04')).toBe(false);
  });
});

describe('FirestorePatientDirectory.listClinic past the scan bound', () => {
  type FakeDoc = { id: string; data: () => Record<string, unknown> };

  const positionOf = (item: FakeDoc) => ({
    startsAt: String(item.data()['startsAt']),
    id: item.id
  });

  // Ordered (startsAt, id) documents behind a query that honours startAfter/limit.
  function directoryOver(docs: FakeDoc[]) {
    const query = (after?: { startsAt: string; id: string }, max = 0) => ({
      orderBy: () => query(after, max),
      startAfter: (...args: unknown[]) => {
        const position =
          typeof args[0] === 'string'
            ? { startsAt: args[0], id: String(args[1]) }
            : positionOf(args[0] as FakeDoc);
        return query(position, max);
      },
      limit: (n: number) => query(after, n),
      get: () => {
        const key = (p: { startsAt: string; id: string }) => p.startsAt + p.id;
        const rest = docs.filter(
          (doc) => after === undefined || key(positionOf(doc)) > key(after)
        );
        const page = rest.slice(0, max);
        return Promise.resolve({ docs: page, size: page.length });
      }
    });
    return new FirestorePatientDirectory({
      collection: () => query()
    } as unknown as Firestore);
  }

  const doc = (
    index: number,
    archived: boolean,
    startsAt = '2026-07-24T04:00:00.000Z'
  ): FakeDoc => ({
    id: `a${String(index).padStart(5, '0')}`,
    data: () => ({
      startsAt,
      patientId: 'patient_opaque_001',
      slotId: 'slot_20260724_1200',
      ...(archived ? { patientArchived: true } : {})
    })
  });

  // Sorts last on its day, and is not a position the next page can start from.
  const unreadable = (index: number) =>
    doc(index, false, '2026-07-24T12:00:00+08:00');

  it('gives an unreadable row no place on the page', async () => {
    const directory = directoryOver([
      doc(0, false),
      unreadable(1),
      doc(2, false, '2026-07-25T04:00:00.000Z')
    ]);
    const { records } = await directory.listClinic(2);
    expect(records.map((row) => row.appointmentId)).toEqual([
      'a00000',
      'a00002'
    ]);
  });

  it('resumes after the last row whose start can be read', async () => {
    const directory = directoryOver([
      ...Array.from({ length: 1019 }, (_, index) => doc(index, true)),
      ...Array.from({ length: 200 }, (_, index) => unreadable(1019 + index)),
      doc(1300, false, '2026-07-25T04:00:00.000Z')
    ]);
    const first = await directory.listClinic(51);
    expect(first.records).toEqual([]);
    expect(first.resumeAfter).toEqual({
      startsAt: '2026-07-24T04:00:00.000Z',
      appointmentId: 'a01018'
    });
    const second = await directory.listClinic(51, undefined, first.resumeAfter);
    expect(second.records.map((row) => row.appointmentId)).toEqual(['a01300']);
  });

  it('returns the last scanned row to resume after, then reaches the active rows behind it', async () => {
    const docs = [
      ...Array.from({ length: 1200 }, (_, index) => doc(index, true)),
      doc(1200, false),
      doc(1201, false)
    ];
    const directory = directoryOver(docs);

    const first = await directory.listClinic(51);

    expect(first.records).toEqual([]);
    expect(first.resumeAfter?.appointmentId).toBe('a01019');
    const second = await directory.listClinic(51, undefined, first.resumeAfter);
    expect(second.records.map((row) => row.appointmentId)).toEqual([
      'a01200',
      'a01201'
    ]);
    expect(second.resumeAfter).toBeUndefined();
  });

  it('has no resume position when the rows ran out, and never returns archived rows', async () => {
    const directory = directoryOver([doc(0, true), doc(1, false)]);

    const result = await directory.listClinic(51);

    expect(result.records.map((row) => row.appointmentId)).toEqual(['a00001']);
    expect(result.resumeAfter).toBeUndefined();
  });
});

describe('toListRecord staff note and follow-up read-back', () => {
  const row = {
    patientId: 'patient_001',
    slotId: 'slot_001',
    bookingKind: 'initial',
    status: 'completed',
    startsAt: '2026-09-29T04:00:00.000Z'
  };

  it('returns the stored note and follow-up decision', () => {
    expect(
      toListRecord('appointment_001', {
        ...row,
        noteTags: ['same_day', 'vip'],
        noteText: '請提早到',
        followUpDecision: 'required',
        followUpDueAt: '2030-01-02T04:15:00.000Z',
        followUpByRole: 'manager'
      })
    ).toMatchObject({
      noteTags: ['same_day'],
      noteText: '請提早到',
      followUp: {
        decision: 'required',
        dueAt: '2030-01-02T04:15:00.000Z',
        recordedByRole: 'manager'
      }
    });
  });

  it('omits them when absent or malformed', () => {
    const record = toListRecord('appointment_001', {
      ...row,
      noteTags: 'same_day',
      noteText: 'x'.repeat(121),
      followUpDecision: 'maybe'
    });
    expect(record).not.toHaveProperty('noteTags');
    expect(record).not.toHaveProperty('noteText');
    expect(record).not.toHaveProperty('followUp');
  });
});

describe('follow-up round is used up by attending it', () => {
  it('does not treat a completed follow-up as holding the entitlement', () => {
    expect(isLiveFollowUp({ status: 'confirmed' })).toBe(true);
    expect(isLiveFollowUp({ status: 'arrived' })).toBe(true);
    expect(isLiveFollowUp({ status: 'cancellation_requested' })).toBe(true);
    expect(isLiveFollowUp({ status: 'completed' })).toBe(false);
    expect(isLiveFollowUp({ status: 'cancelled' })).toBe(false);
  });

  it('closes required when the completed visit is not the recorded source', () => {
    expect(
      followUpConsumedByCompletion(
        {
          required: true,
          sourceAppointmentId: 'appointment_first',
          activeFollowUpAppointmentId: 'appointment_follow_001'
        },
        'appointment_follow_001'
      )
    ).toEqual({ closeRequired: true });
  });

  it('keeps required when the doctor already registered a new round from this visit', () => {
    expect(
      followUpConsumedByCompletion(
        {
          required: true,
          sourceAppointmentId: 'appointment_follow_001',
          activeFollowUpAppointmentId: 'appointment_follow_001'
        },
        'appointment_follow_001'
      )
    ).toEqual({ closeRequired: false });
  });

  it('leaves the state alone when the pointer names another appointment', () => {
    expect(
      followUpConsumedByCompletion(
        { required: true, activeFollowUpAppointmentId: 'appointment_other' },
        'appointment_follow_001'
      )
    ).toBeUndefined();
    expect(
      followUpConsumedByCompletion(undefined, 'appointment_follow_001')
    ).toBeUndefined();
  });
});

describe('toListRecord service items', () => {
  const row = {
    patientId: 'patient_001',
    slotId: 'slot_001',
    bookingKind: 'initial',
    status: 'confirmed',
    startsAt: '2026-09-29T04:00:00.000Z'
  };

  it('reads the primary item and the multi-select', () => {
    expect(
      toListRecord('appointment_001', {
        ...row,
        itemId: 'procedure_septum',
        itemIds: ['procedure_septum', 'procedure_soft_palate']
      })
    ).toMatchObject({
      itemId: 'procedure_septum',
      itemIds: ['procedure_septum', 'procedure_soft_palate']
    });
  });

  it('drops values that are not opaque ids and a one-item array', () => {
    const record = toListRecord('appointment_001', {
      ...row,
      itemId: 'has space',
      itemIds: ['procedure_septum']
    });
    expect(record).not.toHaveProperty('itemId');
    expect(record).not.toHaveProperty('itemIds');
  });
});

describe('readContacts patient flag (DEMO-REQUESTS-2026-12-14)', () => {
  const FLAGGED_AT = '2029-12-20T09:00:00.000Z';

  it.each(['firestore', 'memory'] as const)(
    'reports the flag from the one contact read and omits it otherwise (%s)',
    async (adapter) => {
      const rows = {
        patient_flagged: {
          name: '合成患者甲',
          phoneDigits: '99999999',
          patientFlaggedAt: FLAGGED_AT,
          patientFlagReason: '合成原因甲'
        },
        patient_plain: { name: '合成患者乙', phoneDigits: '88888888' },
        // Marked before reasons existed, and a reason left without its mark.
        patient_old_mark: { name: '合成患者丙', patientFlaggedAt: FLAGGED_AT },
        patient_orphan_reason: {
          name: '合成患者丁',
          patientFlagReason: '合成原因乙'
        }
      };
      const getAll = vi.fn((...refs: Array<{ id: keyof typeof rows }>) =>
        Promise.resolve(refs.map(({ id }) => ({ id, data: () => rows[id] })))
      );
      const memory = new InMemoryPatientDirectory();
      for (const [id, row] of Object.entries(rows))
        memory.patients.set(id, row);
      const directory =
        adapter === 'memory'
          ? memory
          : new FirestorePatientDirectory({
              getAll,
              collection: () => ({ doc: (id: string) => ({ id }) })
            } as unknown as Firestore);

      const contacts = await directory.readContacts([
        'patient_flagged',
        'patient_flagged',
        'patient_plain',
        'patient_old_mark',
        'patient_orphan_reason'
      ]);
      expect(Object.fromEntries(contacts)).toStrictEqual({
        patient_flagged: {
          name: '合成患者甲',
          phone: '99999999',
          flagged: true,
          flagReason: '合成原因甲'
        },
        patient_plain: { name: '合成患者乙', phone: '88888888' },
        patient_old_mark: { name: '合成患者丙', flagged: true },
        patient_orphan_reason: { name: '合成患者丁' }
      });
      if (adapter === 'firestore') expect(getAll).toHaveBeenCalledTimes(1);
    }
  );
});
