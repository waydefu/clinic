import {
  CalendarAvailabilityResponseSchema,
  CalendarCandidateListResponseSchema,
  CalendarChangeCandidateSchema
} from '@beauessence/contracts';
import type { Firestore } from 'firebase-admin/firestore';
import { describe, expect, it, vi } from 'vitest';

import { ConflictError } from '../platform/errors/api-error.js';
import { FirestoreCalendarPilotRepository } from './calendar-pilot.repository.js';

function store(
  value: unknown,
  blocks: readonly unknown[] = [],
  documentIds: readonly string[] = []
) {
  const snapshot = { exists: value !== undefined, data: () => value };
  const query = {
    get: () =>
      Promise.resolve({
        docs: blocks.map((block, index) => ({
          id: documentIds[index] ?? `synthetic_block_${index}`,
          exists: true,
          data: () => block
        }))
      })
  };
  const collection = vi.fn((name: string) => ({
    doc: () => ({
      get: () =>
        Promise.resolve(
          name === 'calendar_pilot_sources' ? { exists: false } : snapshot
        )
    }),
    orderBy: () => ({ limit: () => query }),
    where: () => ({
      get: query.get,
      orderBy: () => ({ ...query, select: () => query, limit: () => query }),
      where: () => ({
        count: () => ({
          get: () => Promise.resolve({ data: () => ({ count: 0 }) })
        })
      })
    })
  }));
  const runTransaction = vi.fn();
  const db = { collection, runTransaction } as unknown as Firestore;
  return {
    repository: new FirestoreCalendarPilotRepository(db),
    collection,
    runTransaction
  };
}

const configuration = {
  activeSourceId: 'synthetic_source',
  version: 1,
  expiresAt: '2030-01-03T00:00:00Z',
  health: 'healthy',
  lastSuccessfulSyncAt: null,
  nextScheduledSyncAt: null,
  inboundEnabled: true,
  outboundEnabled: true
};
const preflight = {
  preflightId: 'synthetic_preflight',
  sourceId: 'synthetic_source',
  expectedVersion: 1,
  status: 'passed',
  readable: true,
  writable: true,
  scannedEvents: 0,
  validEvents: 0,
  invalidEvents: 0,
  completedAt: '2030-01-02T00:00:00Z',
  expiresAt: '2030-01-02T00:15:00Z'
};

describe('CAL-PILOT API stored read boundary', () => {
  describe.each([
    {
      method: 'listSources',
      record: { displayName: 'Synthetic source' },
      malformedRecord: { displayName: 42 },
      expected: { displayName: 'Synthetic source' }
    },
    {
      method: 'listCandidates',
      record: {
        candidateId: 'synthetic_candidate',
        kind: 'create_block',
        status: 'pending',
        displayLabel: 'Synthetic busy',
        startsAt: '2030-01-02T00:00:00Z',
        endsAt: '2030-01-02T00:30:00Z',
        sourceVersion: 1,
        expectedVersion: 0,
        validationErrors: [],
        createdAt: '2030-01-02T00:00:00Z',
        before: null,
        mirrorId: 'synthetic_mirror',
        expectedEtag: 'synthetic_etag',
        sourceId: 'synthetic_source',
        parsed: {
          ok: true,
          kind: 'busy',
          busyReason: 'other',
          displayLabel: 'Synthetic busy',
          startsAt: '2030-01-02T00:00:00Z',
          endsAt: '2030-01-02T00:30:00Z'
        }
      },
      malformedRecord: {
        candidateId: 'synthetic_candidate',
        kind: 'unknown',
        status: 'pending',
        displayLabel: 'Synthetic busy',
        startsAt: '2030-01-02T00:00:00Z',
        endsAt: '2030-01-02T00:30:00Z',
        sourceVersion: 1,
        expectedVersion: 0,
        validationErrors: [],
        createdAt: '2030-01-02T00:00:00Z',
        before: null,
        mirrorId: 'synthetic_mirror',
        expectedEtag: 'synthetic_etag',
        sourceId: 'synthetic_source',
        parsed: {
          ok: true,
          kind: 'busy',
          busyReason: 'other',
          displayLabel: 'Synthetic busy',
          startsAt: '2030-01-02T00:00:00Z',
          endsAt: '2030-01-02T00:30:00Z'
        }
      },
      expected: { candidateId: 'synthetic_candidate', kind: 'create_block' }
    },
    {
      method: 'listSyntheticAppointments',
      record: {
        appointmentId: 'synthetic_appointment',
        patientCode: 'A17',
        bookingKind: 'initial',
        serviceId: 'service_snoring',
        startsAt: '2030-01-02T00:00:00Z',
        endsAt: '2030-01-02T00:30:00Z',
        displayLabel: 'Synthetic appointment',
        version: 1,
        status: 'confirmed',
        sourceId: 'synthetic_source',
        mirrorId: 'synthetic_mirror'
      },
      malformedRecord: { appointmentId: 42 },
      expected: { appointmentId: 'synthetic_appointment', patientCode: 'A17' }
    }
  ] as const)(
    '$method stored read codec',
    ({ method, record, malformedRecord, expected }) => {
      // The candidate list leaves one unreadable record out with a fixed-name
      // warning; every other read still refuses it.
      const expectUnreadable = async (call: Promise<unknown>) => {
        if (method !== 'listCandidates')
          return expect(call).rejects.toThrow('Unreadable CAL-PILOT record.');
        const warn = vi
          .spyOn(console, 'warn')
          .mockImplementation(() => undefined);
        await expect(call).resolves.toEqual([]);
        expect(String(warn.mock.calls[0]?.[0])).toContain(
          'calendar_candidate_unreadable'
        );
        warn.mockRestore();
      };
      it('decodes valid records without changing them or transacting', async () => {
        const before = structuredClone(record);
        const { repository, runTransaction } = store(configuration, [record]);
        await expect(repository[method]()).resolves.toMatchObject([expected]);
        expect(record).toEqual(before);
        expect(runTransaction).not.toHaveBeenCalled();
      });

      it('does not forward uncontracted stored fields into public query results', async () => {
        const stored = { ...record, syntheticInternalOnly: 'synthetic marker' };
        const before = structuredClone(stored);
        const { repository, runTransaction } = store(configuration, [stored]);
        const result = await repository[method]();
        expect(result).toMatchObject([expected]);
        expect(result[0]).not.toHaveProperty('syntheticInternalOnly');
        expect(stored).toEqual(before);
        expect(runTransaction).not.toHaveBeenCalled();
      });

      it.each([1, 2])(
        'rejects schemaVersion %s without transacting',
        async (schemaVersion) => {
          const { repository, runTransaction } = store(configuration, [
            { ...record, schemaVersion }
          ]);
          await expectUnreadable(repository[method]());
          expect(runTransaction).not.toHaveBeenCalled();
        }
      );

      it('rejects malformed records without transacting', async () => {
        const { repository, runTransaction } = store(configuration, [
          malformedRecord
        ]);
        await expectUnreadable(repository[method]());
        expect(runTransaction).not.toHaveBeenCalled();
      });
    }
  );

  it('accepts the existing configuration and empty availability', async () => {
    const { repository, runTransaction } = store(configuration);
    await expect(
      repository.getAvailability('2030-01-02T00:00:00Z')
    ).resolves.toEqual({
      generatedAt: '2030-01-02T00:00:00Z',
      sourceVersion: 1,
      blocks: []
    });
    expect(runTransaction).not.toHaveBeenCalled();
  });

  it('accepts contract-valid synthetic patient codes without rewriting records', async () => {
    const patient = { enabled: true };
    const before = structuredClone(patient);
    const { repository, runTransaction } = store(undefined, [patient], ['A17']);
    await expect(repository.listSyntheticPatients()).resolves.toEqual([
      { patientCode: 'A17' }
    ]);
    expect(patient).toEqual(before);
    expect(runTransaction).not.toHaveBeenCalled();
  });

  it('reads enabled patients by ID only, with no stored fields (D-16)', async () => {
    const data = vi.fn(() => {
      throw new Error('Patient fields must not be consumed.');
    });
    const get = vi.fn().mockResolvedValue({ docs: [{ id: 'A17', data }] });
    const select = vi.fn(() => ({ get }));
    const orderBy = vi.fn(() => ({ select, get }));
    const where = vi.fn(() => ({ orderBy, select, get }));
    const collection = vi.fn(() => ({ where }));
    const repository = new FirestoreCalendarPilotRepository({
      collection
    } as unknown as Firestore);

    await expect(repository.listSyntheticPatients()).resolves.toEqual([
      { patientCode: 'A17' }
    ]);

    expect(collection).toHaveBeenCalledExactlyOnceWith(
      'calendar_pilot_patients'
    );
    expect(where).toHaveBeenCalledExactlyOnceWith('enabled', '==', true);
    expect(orderBy).toHaveBeenCalledExactlyOnceWith('__name__', 'asc');
    expect(select).toHaveBeenCalledExactlyOnceWith();
    expect(get).toHaveBeenCalledOnce();
    expect(data).not.toHaveBeenCalled();
  });

  it.each(['A00', 'A31', 'synthetic_patient'])(
    'refuses a patient document ID outside the existing summary contract: %s',
    async (patientCode) => {
      const patient = { enabled: true };
      const before = structuredClone(patient);
      const { repository, runTransaction } = store(
        undefined,
        [patient],
        [patientCode]
      );
      await expect(repository.listSyntheticPatients()).rejects.toThrow(
        'Unreadable CAL-PILOT record.'
      );
      expect(patient).toEqual(before);
      expect(runTransaction).not.toHaveBeenCalled();
    }
  );

  it('refuses an availability document ID outside the existing wire contract', async () => {
    const block = {
      kind: 'busy',
      startsAt: '2030-01-02T00:00:00Z',
      endsAt: '2030-01-02T00:30:00Z',
      displayLabel: 'Synthetic busy'
    };
    const before = structuredClone(block);
    const { repository, runTransaction } = store(
      configuration,
      [block],
      ['x'.repeat(256)]
    );
    await expect(
      repository.getAvailability('2030-01-02T00:00:00Z')
    ).rejects.toThrow('Unreadable CAL-PILOT record.');
    expect(block).toEqual(before);
    expect(runTransaction).not.toHaveBeenCalled();
  });

  it('accepts an existing availability block without rewriting it', async () => {
    const block = {
      kind: 'appointment',
      bookingKind: 'initial',
      startsAt: '2030-01-02T00:00:00Z',
      endsAt: '2030-01-02T00:30:00Z',
      displayLabel: 'Synthetic appointment',
      sourceVersion: 1
    };
    const before = structuredClone(block);
    const { repository, runTransaction } = store(configuration, [block]);
    const availability = await repository.getAvailability(block.startsAt);
    expect(
      CalendarAvailabilityResponseSchema.safeParse(availability).success
    ).toBe(true);
    expect(availability).toMatchObject({
      blocks: [
        {
          blockId: 'synthetic_block_0',
          kind: 'appointment',
          bookingKind: 'initial',
          startsAt: block.startsAt,
          endsAt: block.endsAt,
          displayLabel: block.displayLabel
        }
      ]
    });
    expect(block).toEqual(before);
    expect(runTransaction).not.toHaveBeenCalled();
  });

  it.each([
    {
      kind: 'busy',
      startsAt: '2030-01-02T00:00:00Z',
      endsAt: '2030-02-30T00:00:00Z',
      displayLabel: 'Synthetic busy'
    },
    {
      kind: 'unknown',
      startsAt: '2030-01-02T00:00:00Z',
      endsAt: '2030-01-02T00:30:00Z',
      displayLabel: 'Synthetic busy'
    },
    {
      kind: 'appointment',
      bookingKind: 'unknown',
      startsAt: '2030-01-02T00:00:00Z',
      endsAt: '2030-01-02T00:30:00Z',
      displayLabel: 'Synthetic appointment'
    },
    {
      kind: 'busy',
      startsAt: '2030-01-02T00:00:00Z',
      endsAt: '2030-01-02T00:30:00Z',
      displayLabel: 'Synthetic busy',
      schemaVersion: 2
    }
  ])(
    'refuses malformed availability rather than returning success',
    async (block) => {
      const { repository, runTransaction } = store(configuration, [block]);
      await expect(
        repository.getAvailability('2030-01-02T00:00:00Z')
      ).rejects.toThrow('Unreadable CAL-PILOT record.');
      expect(runTransaction).not.toHaveBeenCalled();
    }
  );

  it.each([
    null,
    [],
    { ...configuration, expiresAt: 'Jul 25 2026 Z' },
    { ...configuration, version: -1 },
    { ...configuration, inboundEnabled: 'true' },
    { ...configuration, schemaVersion: 2 }
  ])('refuses malformed configuration before further reads', async (value) => {
    const { repository, collection, runTransaction } = store(value);
    await expect(
      repository.getAvailability('2030-01-02T00:00:00Z')
    ).rejects.toThrow('Unreadable CAL-PILOT record.');
    expect(collection).toHaveBeenCalledTimes(1);
    expect(runTransaction).not.toHaveBeenCalled();
  });

  it('renders omitted sync clocks as null without a write', async () => {
    const legacy = {
      activeSourceId: configuration.activeSourceId,
      version: configuration.version,
      expiresAt: configuration.expiresAt,
      health: configuration.health,
      inboundEnabled: configuration.inboundEnabled,
      outboundEnabled: configuration.outboundEnabled
    };
    const { repository, runTransaction } = store(legacy);
    const result = await repository.getStatus('2030-01-02T00:00:00Z');
    expect(result.lastSuccessfulSyncAt).toBeNull();
    expect(result.nextScheduledSyncAt).toBeNull();
    expect(runTransaction).not.toHaveBeenCalled();
  });

  it('accepts configuration with previousSourceId: null on read and rejects rollback with ConflictError', async () => {
    const initialConfiguration = {
      ...configuration,
      previousSourceId: null
    };
    const { repository, runTransaction } = store(
      initialConfiguration,
      [{ displayName: 'Synthetic source' }],
      [configuration.activeSourceId]
    );
    const status = await repository.getStatus('2030-01-02T00:00:00Z');
    expect(status.health).toBe('healthy');
    const sources = await repository.listSources();
    expect(sources).toMatchObject([
      {
        sourceId: configuration.activeSourceId,
        active: true,
        previous: false
      }
    ]);
    expect(runTransaction).not.toHaveBeenCalled();

    const get = vi.fn((ref: { readonly collection: string }) =>
      Promise.resolve(
        ref.collection === 'calendar_pilot_configuration'
          ? { exists: true, data: () => initialConfiguration }
          : { exists: false, data: () => undefined }
      )
    );
    const transaction = { get };
    const rollbackDb = {
      collection: (collection: string) => ({
        doc: (id: string) => ({ collection, id })
      }),
      runTransaction: <T>(body: (tx: typeof transaction) => Promise<T>) =>
        body(transaction)
    } as unknown as Firestore;
    const rollbackRepository = new FirestoreCalendarPilotRepository(rollbackDb);

    await expect(
      rollbackRepository.rollbackSource({
        actorId: 'synthetic_actor',
        idempotencyKey: 'synthetic_rollback_null_prev',
        expectedVersion: 1,
        preflightId: 'synthetic_preflight',
        occurredAt: '2030-01-02T00:00:00Z'
      })
    ).rejects.toBeInstanceOf(ConflictError);
    expect(get).not.toHaveBeenCalledWith(
      expect.objectContaining({ collection: 'calendar_pilot_sources' })
    );
  });

  it('validates the existing preflight wire shape on read', async () => {
    await expect(
      store(preflight).repository.getSourcePreflight('synthetic_preflight')
    ).resolves.toEqual(preflight);
  });

  it.each([
    { ...preflight, status: 'unknown' },
    { ...preflight, writable: 'true' },
    { ...preflight, expectedVersion: -1 },
    { ...preflight, expiresAt: '2030-02-30T00:00:00Z' }
  ])('refuses malformed preflight instead of success', async (value) => {
    const { repository, runTransaction } = store(value);
    await expect(
      repository.getSourcePreflight('synthetic_preflight')
    ).rejects.toThrow('Unreadable CAL-PILOT record.');
    expect(runTransaction).not.toHaveBeenCalled();
  });
});

describe('CAL-PILOT clinic appointment candidates (F-W12-02)', () => {
  const parsed = {
    ok: false,
    errors: ['title_format_invalid']
  };
  // A CAL-PILOT update, cancel or conflict always has a readable entry.
  const pilotParsed = {
    ok: true,
    kind: 'appointment',
    patientCode: 'A17',
    bookingKind: 'initial',
    serviceId: 'service_snoring',
    displayLabel: 'A17，初診，止鼾',
    startsAt: '2030-01-02T04:00:00.000Z',
    endsAt: '2030-01-02T04:30:00.000Z'
  };
  const candidate = (
    candidateId: string,
    kind: string,
    appointmentId: string | null,
    extra: Record<string, unknown> = {}
  ) => ({
    candidateId,
    kind,
    status: 'pending',
    displayLabel: '診所預約',
    startsAt: null,
    endsAt: null,
    sourceVersion: 1,
    expectedVersion: 0,
    validationErrors: [],
    createdAt: '2030-01-02T00:00:00Z',
    appointmentId,
    before: null,
    mirrorId: 'synthetic_mirror',
    expectedEtag: 'synthetic_etag',
    sourceId: 'synthetic_source',
    parsed,
    ...(appointmentId === null ? {} : { localRecordId: appointmentId }),
    ...extra
  });

  function linkedStore(
    candidates: readonly Record<string, unknown>[],
    documents: Record<string, Record<string, unknown>>
  ) {
    // Like Firestore, honour the trailing `{ fieldMask }` option.
    const getAll = vi.fn((...args: unknown[]) => {
      const { fieldMask } = args.pop() as { fieldMask: string[] };
      const refs = args as { path: string }[];
      return Promise.resolve(
        refs.map(({ path }) => ({
          id: path.split('/')[1],
          exists: documents[path] !== undefined,
          data: () =>
            documents[path] === undefined
              ? undefined
              : Object.fromEntries(
                  Object.entries(documents[path]).filter(([key]) =>
                    fieldMask.includes(key)
                  )
                )
        }))
      );
    });
    const query = {
      get: () =>
        Promise.resolve({
          docs: candidates.map((record) => ({
            id: record['candidateId'],
            exists: true,
            data: () => record
          }))
        })
    };
    const collection = vi.fn((name: string) => ({
      doc: (id: string) => ({
        path: `${name}/${id}`,
        get: () => Promise.resolve({ exists: true, data: () => configuration })
      }),
      where: () => ({ orderBy: () => ({ limit: () => query }) })
    }));
    const db = { collection, getAll } as unknown as Firestore;
    return { repository: new FirestoreCalendarPilotRepository(db), getAll };
  }

  const configurationDocument = () => ({
    get: () => Promise.resolve({ exists: true, data: () => configuration })
  });

  const patient = {
    name: '合成患者甲',
    phoneDigits: '0900000001',
    birthMonthDay: '--05-20',
    nationality: 'domestic'
  };

  it('adds the clinic time and patient name, and nothing else from the records', async () => {
    const { repository, getAll } = linkedStore(
      [
        candidate('cand_open', 'cancel_appointment', 'appointment_open', {
          appointmentStatusAtDetection: 'confirmed',
          appointmentStartsAtAtDetection: '2030-01-01T02:00:00.000Z'
        }),
        candidate('cand_done', 'cancel_appointment', 'appointment_done', {
          appointmentStatusAtDetection: 'confirmed',
          appointmentStartsAtAtDetection: '2030-01-03T03:00:00.000Z'
        })
      ],
      {
        'appointments/appointment_open': {
          status: 'confirmed',
          startsAt: '2030-01-04T02:00:00.000Z',
          patientId: 'patient_opaque_001',
          note: '合成備註',
          serviceId: 'service_snoring'
        },
        'appointments/appointment_done': {
          status: 'completed',
          startsAt: '2030-01-05T06:00:00.000Z',
          patientId: 'patient_opaque_002'
        },
        'patients/patient_opaque_001': patient,
        'patients/patient_opaque_002': { ...patient, name: '合成患者乙' }
      }
    );
    const listed = await repository.listCandidates();
    expect(listed).toEqual([
      expect.objectContaining({
        candidateId: 'cand_open',
        appointmentPatientName: '合成患者甲',
        // Open: the live clinic time, one slot long.
        before: {
          kind: 'appointment',
          displayLabel: '診所預約',
          startsAt: '2030-01-04T02:00:00.000Z',
          endsAt: '2030-01-04T02:30:00.000Z'
        }
      }),
      expect.objectContaining({
        candidateId: 'cand_done',
        appointmentPatientName: '合成患者乙',
        // Not open any more: the time the clinic had at detection.
        before: expect.objectContaining({
          startsAt: '2030-01-03T03:00:00.000Z',
          endsAt: '2030-01-03T03:30:00.000Z'
        })
      })
    ]);
    for (const item of listed) {
      expect(CalendarChangeCandidateSchema.safeParse(item).success).toBe(true);
      const text = JSON.stringify(item);
      for (const leaked of [
        '0900000001',
        '05-20',
        'domestic',
        'patient_opaque',
        '合成備註',
        'service_snoring'
      ])
        expect(text).not.toContain(leaked);
      expect(item).not.toHaveProperty('appointmentStartsAtAtDetection');
    }
    // One batched read per collection, not one per candidate.
    expect(getAll).toHaveBeenCalledTimes(2);
    // Allow-list: only the fields the review card renders are requested.
    const masks = getAll.mock.calls.map(
      (call) => (call.at(-1) as { fieldMask: string[] }).fieldMask
    );
    expect(masks).toEqual([
      ['status', 'startsAt', 'patientId'],
      ['name', 'archivedAt']
    ]);
  });

  it('serves the days of an all-day event, and an older card as it was', async () => {
    const oneDay = { startDate: '2030-01-04' };
    const severalDays = { startDate: '2030-01-04', endDate: '2030-01-07' };
    const { repository } = linkedStore(
      [
        candidate('cand_moved', 'update_appointment', 'appointment_open', {
          allDay: oneDay
        }),
        candidate('cand_unmatched', 'unmatched', null, {
          status: 'unmatched',
          displayLabel: '未對應事件',
          allDay: severalDays
        }),
        candidate('cand_title', 'invalid_format', null, {
          displayLabel: '格式需修正',
          validationErrors: ['appointment_all_day', 'time_missing'],
          allDay: oneDay
        }),
        // Stored before the field existed.
        candidate('cand_older', 'unmatched', null, {
          status: 'unmatched',
          displayLabel: '未對應事件'
        })
      ],
      {
        'appointments/appointment_open': {
          status: 'confirmed',
          startsAt: '2030-01-04T02:00:00.000Z',
          patientId: 'patient_opaque_001'
        },
        'patients/patient_opaque_001': patient
      }
    );
    const listed = CalendarCandidateListResponseSchema.parse(
      await repository.listCandidates()
    );
    expect(
      listed.map(({ candidateId, allDay }) => [candidateId, allDay])
    ).toEqual([
      ['cand_moved', oneDay],
      ['cand_unmatched', severalDays],
      ['cand_title', oneDay],
      ['cand_older', undefined]
    ]);
    expect(listed.at(-1)).not.toHaveProperty('allDay');
    // A day never becomes an instant.
    for (const { startsAt, endsAt } of listed)
      expect([startsAt, endsAt]).toEqual([null, null]);
  });

  it('leaves the clinic side unread when the appointment is missing, and skips archived patients', async () => {
    const { repository } = linkedStore(
      [
        candidate('cand_missing', 'update_appointment', 'appointment_gone', {
          appointmentStartsAtAtDetection: '2030-01-03T03:00:00.000Z'
        }),
        candidate('cand_archived', 'cancel_appointment', 'appointment_kept'),
        // A CAL-PILOT event links into calendar_pilot_appointments, not here.
        candidate('cand_pilot', 'update_appointment', 'appointment_kept', {
          displayLabel: pilotParsed.displayLabel,
          parsed: pilotParsed
        }),
        candidate('cand_block', 'create_block', null)
      ],
      {
        'appointments/appointment_kept': {
          status: 'confirmed',
          startsAt: '2030-01-04T02:00:00.000Z',
          patientId: 'patient_opaque_003'
        },
        'patients/patient_opaque_003': {
          ...patient,
          archivedAt: '2030-01-01T00:00:00.000Z'
        }
      }
    );
    const [missing, archived, pilot, block] = await repository.listCandidates();
    expect(missing).toMatchObject({ before: null });
    expect(missing).not.toHaveProperty('appointmentPatientName');
    expect(pilot).toMatchObject({ before: null });
    expect(pilot).not.toHaveProperty('appointmentPatientName');
    expect(archived).toMatchObject({
      before: { startsAt: '2030-01-04T02:00:00.000Z' }
    });
    expect(archived).not.toHaveProperty('appointmentPatientName');
    expect(block).toMatchObject({ before: null });
    expect(block).not.toHaveProperty('appointmentPatientName');
  });

  it('tells a clinic booking from a CAL-PILOT one by the stored entry, not by the label', async () => {
    const { repository } = linkedStore(
      [
        candidate('cand_clinic', 'update_appointment', 'appointment_open', {
          displayLabel: '門診預約'
        }),
        candidate('cand_pilot', 'update_appointment', 'appointment_open', {
          displayLabel: '診所預約',
          parsed: pilotParsed
        })
      ],
      {
        'appointments/appointment_open': {
          status: 'confirmed',
          startsAt: '2030-01-04T02:00:00.000Z',
          patientId: 'patient_opaque_001'
        },
        'patients/patient_opaque_001': patient
      }
    );
    const [clinic, pilot] = await repository.listCandidates();
    expect(clinic).toMatchObject({
      appointmentPatientName: '合成患者甲',
      before: { startsAt: '2030-01-04T02:00:00.000Z' }
    });
    expect(pilot).toMatchObject({ before: null });
    expect(pilot).not.toHaveProperty('appointmentPatientName');
  });

  it('leaves out a stored candidate that carries the read-time patient name', async () => {
    const { repository } = linkedStore(
      [
        candidate('cand_stored', 'cancel_appointment', 'appointment_open', {
          appointmentPatientName: '舊的姓名'
        }),
        candidate('cand_fine', 'cancel_appointment', 'appointment_open')
      ],
      {}
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const listed = await repository.listCandidates();
    expect(listed.map((item) => item.candidateId)).toEqual(['cand_fine']);
    warn.mockRestore();
  });

  it('lists actionable candidates before unmatched ones, from two reads of the same index', async () => {
    const reads: unknown[][] = [];
    const rows = (...ids: string[]) =>
      ids.map((id) => candidate(id, 'update_appointment', null));
    const queryOf = (records: Record<string, unknown>[]) => ({
      get: () =>
        Promise.resolve({
          docs: records.map((record) => ({
            id: record['candidateId'],
            exists: true,
            data: () => record
          }))
        })
    });
    const collection = vi.fn(() => ({
      doc: configurationDocument,
      where: (...args: unknown[]) => {
        reads.push(args);
        const unmatched = (args[2] as string[]).includes('unmatched');
        return {
          orderBy: () => ({
            limit: () =>
              queryOf(
                unmatched
                  ? rows('cand_u1', 'cand_u2').map((row) => ({
                      ...row,
                      status: 'unmatched',
                      kind: 'unmatched'
                    }))
                  : rows('cand_p1', 'cand_p2')
              )
          })
        };
      }
    }));
    const repository = new FirestoreCalendarPilotRepository({
      collection,
      getAll: () => Promise.resolve([])
    } as unknown as Firestore);
    const listed = await repository.listCandidates();
    expect(listed.map((item) => item.candidateId)).toEqual([
      'cand_p1',
      'cand_p2',
      'cand_u1',
      'cand_u2'
    ]);
    expect(reads).toEqual([
      ['status', 'in', ['pending', 'conflict']],
      ['status', 'in', ['unmatched']]
    ]);
  });

  it('does not let unreadable records use up places in the page', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const stored = [
      ...Array.from({ length: 20 }, () => ({ candidateId: 42 })),
      ...Array.from({ length: 120 }, (_, index) =>
        candidate(`cand_${index}`, 'create_block', null)
      )
    ];
    const limits: number[] = [];
    const repository = new FirestoreCalendarPilotRepository({
      collection: () => ({
        doc: configurationDocument,
        where: (_field: string, _op: string, statuses: string[]) => ({
          orderBy: () => ({
            limit: (count: number) => {
              limits.push(count);
              return {
                get: () =>
                  Promise.resolve({
                    docs: statuses.includes('unmatched')
                      ? []
                      : stored.slice(0, count).map((record, index) => ({
                          id: `document_${index}`,
                          exists: true,
                          data: () => record
                        }))
                  })
              };
            }
          })
        })
      }),
      getAll: () => Promise.resolve([])
    } as unknown as Firestore);
    const listed = await repository.listCandidates();
    expect(listed).toHaveLength(100);
    expect(listed[0]?.candidateId).toBe('cand_0');
    expect(limits).toEqual([150, 150]);
    warn.mockRestore();
  });

  /** Stored cards in createdAt order, read in pages like Firestore does. */
  function pagedStore(stored: readonly Record<string, unknown>[]) {
    const reads: number[] = [];
    const counted: unknown[][][] = [];
    const page = (rows: typeof stored, from: number, size: number) => ({
      get: () => {
        reads.push(from);
        return Promise.resolve({
          docs: rows.slice(from, from + size).map((record, index) => ({
            id: record['candidateId'],
            position: from + index,
            exists: true,
            data: () => record
          }))
        });
      },
      startAfter: (last: { position: number }) =>
        page(rows, last.position + 1, size)
    });
    const filtered = (filters: unknown[][]) => ({
      where: (...next: unknown[]) => filtered([...filters, next]),
      count: () => ({
        get: () => {
          counted.push(filters);
          const count = stored.filter((record) =>
            filters.every(
              ([field, , value]) => record[field as string] === value
            )
          ).length;
          return Promise.resolve({ data: () => ({ count }) });
        }
      }),
      orderBy: () => ({
        limit: (size: number) =>
          page(
            stored.filter((record) =>
              (filters[0]![2] as unknown[]).includes(record['status'])
            ),
            0,
            size
          )
      })
    });
    const repository = new FirestoreCalendarPilotRepository({
      collection: (name: string) => ({
        doc: () => ({
          get: () =>
            Promise.resolve(
              name === 'calendar_pilot_sources'
                ? { exists: false }
                : { exists: true, data: () => configuration }
            )
        }),
        where: (...next: unknown[]) => filtered([next])
      }),
      getAll: () => Promise.resolve([])
    } as unknown as Firestore);
    return { repository, reads, counted };
  }

  const cards = (count: number, sourceVersion: number, prefix: string) =>
    Array.from({ length: count }, (_, index) =>
      candidate(`${prefix}_${index}`, 'create_block', null, { sourceVersion })
    );

  it('lists and counts only cards of the current source version', async () => {
    const { repository, reads, counted } = pagedStore([
      ...cards(160, 0, 'old'),
      ...cards(2, 1, 'current'),
      candidate('old_conflict', 'create_block', null, {
        sourceVersion: 0,
        status: 'conflict'
      }),
      candidate('current_conflict', 'create_block', null, {
        status: 'conflict'
      })
    ]);
    const listed = await repository.listCandidates();
    expect(listed.map((item) => item.candidateId)).toEqual([
      'current_0',
      'current_1',
      'current_conflict'
    ]);
    // One extra page for the 160 old cards; none for the unmatched queue.
    expect(reads.sort((left, right) => left - right)).toEqual([0, 0, 150]);
    await expect(
      repository.getStatus('2030-01-02T00:00:00Z')
    ).resolves.toMatchObject({ pendingCandidateCount: 2, conflictCount: 1 });
    expect(counted).toHaveLength(2);
  });

  it('stops after ten pages, so old cards cannot make the read unbounded', async () => {
    const { repository, reads } = pagedStore([
      ...cards(1_600, 0, 'old'),
      ...cards(1, 1, 'current')
    ]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(repository.listCandidates()).resolves.toEqual([]);
    expect(reads).toHaveLength(11);
    // The missing card is reported, not silently absent.
    expect(warn.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
      { severity: 'WARNING', event: 'calendar_candidate_list_incomplete' }
    ]);
    warn.mockRestore();
  });

  it('still lists the candidates when the enrichment reads are rejected', async () => {
    const { repository, getAll } = linkedStore(
      [candidate('cand_linked', 'update_appointment', 'appointment_open')],
      {}
    );
    getAll.mockRejectedValue(new Error('synthetic unavailable'));
    const [linked] = await repository.listCandidates();
    expect(linked).toMatchObject({ candidateId: 'cand_linked', before: null });
    expect(linked).not.toHaveProperty('appointmentPatientName');
  });
});
