import { CalendarPilotCandidateRecordSchema } from '@beauessence/contracts';
import { FieldValue, type Firestore } from 'firebase-admin/firestore';
import {
  buildClinicCalendarEventBody,
  calendarEventIdForAppointment
} from '@beauessence/domain';
import { describe, expect, it, vi } from 'vitest';

import { FirestoreCalendarSyncRepository } from './firestore-calendar-sync.repository.js';
import {
  CalendarSyncEngine,
  type CalendarSyncCommit,
  type ExternalCalendarEvent
} from './sync-engine.js';

function repository(value: unknown) {
  const snapshot = {
    exists: value !== undefined,
    data: () => value,
    updateTime: { seconds: 1, nanoseconds: 0 }
  };
  const writes = vi.fn();
  const db = {
    collection: () => ({
      doc: () => ({ get: () => Promise.resolve(snapshot) })
    }),
    runTransaction: writes
  } as unknown as Firestore;
  return {
    repository: new FirestoreCalendarSyncRepository(db, 'synthetic'.repeat(8)),
    writes
  };
}

const configuration = {
  activeSourceId: 'synthetic_source',
  version: 1,
  expiresAt: '2030-01-03T00:00:00Z'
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

describe('CAL-PILOT worker stored read boundary', () => {
  it.each(['2030-01-02T00:00:00Z', '2030-01-02T00:00:00.123456789Z'])(
    'preserves a minimal authoritative projection with UTC startsAt %s',
    async (startsAt) => {
      const value = { status: 'confirmed', startsAt, bookingKind: 'initial' };
      const store = repository(value);
      await expect(
        store.repository.loadAuthoritativeAppointment('synthetic_appointment')
      ).resolves.toEqual({
        appointmentId: 'synthetic_appointment',
        ...value,
        readVersion: { seconds: 1, nanoseconds: 0 }
      });
      expect(store.writes).not.toHaveBeenCalled();
    }
  );

  it.each([
    'Jul 25 2030 Z',
    '2030-02-30T00:00:00Z',
    '2030-01-02T24:00:00Z',
    '2030-01-02T00:00:00+08:00',
    '2030-01-02',
    ''
  ])('does not admit stored authoritative startsAt %s', async (startsAt) => {
    const store = repository({
      status: 'confirmed',
      startsAt,
      bookingKind: 'initial'
    });
    await expect(
      store.repository.loadAuthoritativeAppointment('synthetic_appointment')
    ).resolves.toEqual({
      unreadable: true,
      readVersion: { seconds: 1, nanoseconds: 0 }
    });
    expect(store.writes).not.toHaveBeenCalled();
  });

  it('keeps a missing authoritative appointment absent', async () => {
    await expect(
      repository(undefined).repository.loadAuthoritativeAppointment(
        'synthetic_appointment'
      )
    ).resolves.toBeUndefined();
  });

  it('keeps a missing source distinct from a malformed source', async () => {
    await expect(
      repository(undefined).repository.findSource('synthetic_source')
    ).resolves.toBeUndefined();
    await expect(
      repository({ enabled: true }).repository.findSource('synthetic_source')
    ).rejects.toThrow('Unreadable CAL-PILOT record.');
  });

  it('accepts an allowlisted source without coercing persisted values', async () => {
    const source = { displayName: 'Synthetic source', enabled: true };
    await expect(
      repository(source).repository.findSource('synthetic_source')
    ).resolves.toEqual({ sourceId: 'synthetic_source', ...source });
  });

  it.each([
    { displayName: 'Synthetic source' },
    { syncToken: 'synthetic_token' },
    { lastSyncedAt: '2030-01-02T00:00:00Z' }
  ])('reads sync state without unrelated source fields', async (value) => {
    const result =
      await repository(value).repository.loadSyncState('synthetic_source');
    expect(result.sourceId).toBe('synthetic_source');
    expect(result.syncToken).toBe(
      'syncToken' in value ? value.syncToken : undefined
    );
    expect(result.lastSuccessfulSyncAt).toBe(
      'lastSyncedAt' in value ? value.lastSyncedAt : undefined
    );
  });

  it.each([
    { syncToken: 12 },
    { lastSyncedAt: 'Jul 25 2026 Z' },
    { lastFullSyncAt: '2030-02-30T00:00:00Z' },
    { schemaVersion: 2 }
  ])('still rejects malformed sync state without a write', async (value) => {
    const store = repository(value);
    await expect(
      store.repository.loadSyncState('synthetic_source')
    ).rejects.toThrow('Unreadable CAL-PILOT record.');
    expect(store.writes).not.toHaveBeenCalled();
  });

  it('accepts the existing configuration without a new data version', async () => {
    await expect(
      repository(configuration).repository.loadSourceConfiguration()
    ).resolves.toEqual(configuration);
  });

  it.each([
    null,
    [],
    { ...configuration, version: -1 },
    { ...configuration, expiresAt: 'Jul 25 2026 Z' },
    { ...configuration, schemaVersion: 2 }
  ])('fails closed on malformed configuration', async (value) => {
    const store = repository(value);
    await expect(store.repository.loadSourceConfiguration()).rejects.toThrow(
      'Unreadable CAL-PILOT record.'
    );
    expect(store.writes).not.toHaveBeenCalled();
  });

  it.each([{ ids: [] }, { ids: ['synthetic_enabled'] }])(
    'projects only enabled patient references for configuration: %j',
    async ({ ids }) => {
      const data = vi.fn(() => {
        throw new Error('Patient fields must not be consumed.');
      });
      const get = vi.fn().mockResolvedValue({
        docs: ids.map((id) => ({ id, data }))
      });
      const select = vi.fn(() => ({ get }));
      const where = vi.fn(() => ({ select, get }));
      const db = {
        collection: (name: string) =>
          name === 'calendar_pilot_patients'
            ? { where }
            : {
                doc: () => ({
                  get: () =>
                    Promise.resolve({ exists: true, data: () => configuration })
                })
              }
      } as unknown as Firestore;

      const result = await new FirestoreCalendarSyncRepository(
        db,
        'synthetic'.repeat(8)
      ).loadConfiguration();

      expect(where).toHaveBeenCalledExactlyOnceWith('enabled', '==', true);
      expect(select).toHaveBeenCalledExactlyOnceWith();
      expect(get).toHaveBeenCalledOnce();
      expect(data).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        ...configuration,
        sourceVersion: configuration.version,
        knownPatientCodes: new Set(ids)
      });
    }
  );

  it('normalizes initial bootstrap configuration with previousSourceId: null', async () => {
    const bootstrappedConfiguration = {
      activeSourceId: 'c1_synthetic_calendar',
      previousSourceId: null,
      version: 1,
      expiresAt: '2030-01-03T00:00:00Z',
      health: 'idle',
      lastSuccessfulSyncAt: null,
      nextScheduledSyncAt: null,
      inboundEnabled: true,
      outboundEnabled: true,
      workerLeaseOwner: null,
      workerLeaseExpiresAt: null,
      synthetic: true
    };
    const getPatients = vi.fn().mockResolvedValue({ docs: [] });
    const select = vi.fn(() => ({ get: getPatients }));
    const where = vi.fn(() => ({ select, get: getPatients }));
    const writes = vi.fn();
    const db = {
      collection: (name: string) =>
        name === 'calendar_pilot_patients'
          ? { where }
          : {
              doc: () => ({
                get: () =>
                  Promise.resolve({
                    exists: true,
                    data: () => bootstrappedConfiguration
                  })
              })
            },
      runTransaction: writes
    } as unknown as Firestore;
    const repo = new FirestoreCalendarSyncRepository(db, 'synthetic'.repeat(8));

    const sourceConfiguration = await repo.loadSourceConfiguration();
    expect(sourceConfiguration).toEqual({
      activeSourceId: 'c1_synthetic_calendar',
      version: 1,
      expiresAt: '2030-01-03T00:00:00Z'
    });
    expect(sourceConfiguration).not.toHaveProperty('previousSourceId');

    const fullConfiguration = await repo.loadConfiguration();
    expect(fullConfiguration).toEqual({
      activeSourceId: 'c1_synthetic_calendar',
      sourceVersion: 1,
      version: 1,
      expiresAt: '2030-01-03T00:00:00Z',
      pseudonymKey: 'synthetic'.repeat(8),
      knownPatientCodes: new Set()
    });
    expect(fullConfiguration).not.toHaveProperty('previousSourceId');
    expect(writes).not.toHaveBeenCalled();
  });

  it('accepts the same completed preflight as the API', async () => {
    await expect(
      repository(preflight).repository.findPreflight('synthetic_preflight')
    ).resolves.toEqual(preflight);
  });

  it.each([
    { ...preflight, readable: 'true' },
    { ...preflight, expectedVersion: -1 },
    { ...preflight, expiresAt: '2030-01-02T24:00:00Z' },
    { ...preflight, schemaVersion: 2 }
  ])('rejects malformed preflight before any worker write', async (value) => {
    const store = repository(value);
    await expect(
      store.repository.findPreflight('synthetic_preflight')
    ).rejects.toThrow('Unreadable CAL-PILOT record.');
    expect(store.writes).not.toHaveBeenCalled();
  });
});

describe('CAL-PILOT candidate transaction read boundary', () => {
  const createdAt = '2030-01-02T00:00:00Z';
  const parsed = {
    ok: true,
    kind: 'busy',
    busyReason: 'meeting',
    displayLabel: 'Synthetic meeting',
    startsAt: createdAt,
    endsAt: '2030-01-02T00:30:00Z'
  } as const;
  const commit: CalendarSyncCommit = {
    sourceId: 'synthetic_source',
    expectedSourceVersion: 1,
    nextSyncToken: 'synthetic_next_token',
    completedAt: createdAt,
    fullSync: false,
    mutations: [
      {
        mirror: {
          mirrorId: 'synthetic_mirror',
          sourceId: 'synthetic_source',
          externalEventId: 'synthetic_event',
          etag: 'synthetic_etag',
          externalStatus: 'confirmed',
          sourceVersion: 1,
          parsed,
          localDirty: false,
          updatedAt: createdAt
        },
        candidate: {
          candidateId: 'synthetic_candidate',
          mirrorId: 'synthetic_mirror',
          expectedEtag: 'synthetic_etag',
          kind: 'create_block',
          sourceId: 'synthetic_source',
          sourceVersion: 1,
          expectedVersion: 0,
          parsed,
          validationErrors: [],
          createdAt
        }
      }
    ]
  };

  function candidateTransaction(value: unknown) {
    const writes = vi.fn<(ref: { path: string }, data: unknown) => void>();
    const transaction = {
      get: (ref: { id: string; path: string }) =>
        Promise.resolve({
          id: ref.id,
          ref,
          exists:
            ref.path === 'calendar_pilot_configuration/active' ||
            value !== undefined,
          data: () =>
            ref.path === 'calendar_pilot_configuration/active'
              ? configuration
              : value
        }),
      set: writes,
      create: writes,
      update: writes
    };
    const db = {
      collection: (name: string) => ({
        doc: (id: string) => ({ id, path: `${name}/${id}` })
      }),
      runTransaction: (operation: (tx: unknown) => Promise<void>) =>
        operation(transaction)
    } as unknown as Firestore;
    return {
      repository: new FirestoreCalendarSyncRepository(
        db,
        'synthetic'.repeat(8)
      ),
      writes
    };
  }

  it('tells staff when the unmatched event was already deleted in Google', async () => {
    const { repository, writes } = candidateTransaction(undefined);
    const [mutation] = commit.mutations;
    const unreadable = { ok: false, errors: ['title_missing'] } as const;
    await repository.commitSync({
      ...commit,
      mutations: [
        {
          mirror: {
            ...mutation!.mirror,
            externalStatus: 'cancelled',
            parsed: unreadable
          },
          candidate: {
            ...mutation!.candidate!,
            kind: 'unmatched',
            parsed: unreadable
          }
        }
      ]
    });
    expect(
      writes.mock.calls.find(
        ([ref]) => ref.path === 'calendar_pilot_candidates/synthetic_candidate'
      )?.[1]
    ).toMatchObject({
      status: 'unmatched',
      displayLabel: 'Google 上已刪除的事件'
    });
  });

  it('stores the days of an all-day event as dates, with no clock time', async () => {
    const { repository, writes } = candidateTransaction(undefined);
    const [mutation] = commit.mutations;
    const untitled = { ok: false, errors: ['title_format_invalid'] } as const;
    const allDay = { startDate: '2030-01-02', endDate: '2030-01-05' };
    await repository.commitSync({
      ...commit,
      mutations: [
        {
          mirror: { ...mutation!.mirror, parsed: untitled },
          candidate: {
            ...mutation!.candidate!,
            kind: 'unmatched',
            parsed: untitled,
            allDay
          }
        }
      ]
    });
    const stored = writes.mock.calls.find(
      ([ref]) => ref.path === 'calendar_pilot_candidates/synthetic_candidate'
    )?.[1];
    expect(stored).toMatchObject({ startsAt: null, endsAt: null, allDay });
    expect(CalendarPilotCandidateRecordSchema.parse(stored)).toEqual(stored);
  });

  it('removes the title pre-fill of a candidate a newer revision supersedes', async () => {
    const { repository, writes } = candidateTransaction({
      status: 'unmatched',
      kind: 'unmatched',
      expectedVersion: 2,
      titlePrefill: {
        bookingKind: 'initial',
        name: '合成患者甲',
        phoneDigits: '0900000000',
        birthMonthDay: '--05-20'
      }
    });
    const [mutation] = commit.mutations;
    await repository.commitSync({
      ...commit,
      mutations: [{ ...mutation!, supersedesCandidateId: 'old_candidate' }]
    });
    const update = writes.mock.calls.find(
      ([ref]) => ref?.path === 'calendar_pilot_candidates/old_candidate'
    )?.[1] as Record<string, { isEqual(other: unknown): boolean }>;
    expect(update).toMatchObject({ status: 'superseded', expectedVersion: 3 });
    expect(update['titlePrefill']?.isEqual(FieldValue.delete())).toBe(true);
  });

  it.each([false, true])(
    'checks an initially missing appointment at commit (created=%s)',
    async (created) => {
      const writes = vi.fn();
      const getAll = vi.fn((ref: { id: string }) =>
        Promise.resolve([
          {
            id: ref.id,
            exists: created,
            data: () =>
              created
                ? {
                    status: 'confirmed',
                    startsAt: createdAt,
                    bookingKind: 'initial'
                  }
                : undefined
          }
        ])
      );
      const transaction = {
        get: (ref: { id: string; path: string }) =>
          Promise.resolve({
            id: ref.id,
            // The outbox jobs of the appointment: none.
            docs: [],
            exists: ref.path === 'calendar_pilot_configuration/active',
            data: () =>
              ref.path === 'calendar_pilot_configuration/active'
                ? configuration
                : undefined
          }),
        getAll,
        set: writes,
        create: writes,
        update: writes
      };
      const db = {
        collection: (name: string) => ({
          doc: (id: string) => ({
            id,
            path: `${name}/${id}`,
            get: () => Promise.resolve({ exists: false })
          }),
          where: () => ({ id: name, path: name })
        }),
        runTransaction: (operation: (tx: unknown) => Promise<void>) =>
          operation(transaction)
      } as unknown as Firestore;
      const store = new FirestoreCalendarSyncRepository(
        db,
        'synthetic'.repeat(8)
      );
      await expect(
        store.loadAuthoritativeAppointment('synthetic_appointment')
      ).resolves.toBeUndefined();
      const guardedCommit: CalendarSyncCommit = {
        ...commit,
        mutations: commit.mutations.map((mutation) => ({
          ...mutation,
          appointmentGuard: { appointmentId: 'synthetic_appointment' }
        }))
      };
      if (created) {
        await expect(store.commitSync(guardedCommit)).rejects.toThrow(
          'Calendar appointment changed before sync commit.'
        );
        expect(writes).not.toHaveBeenCalled();
      } else {
        await expect(store.commitSync(guardedCommit)).resolves.toBeUndefined();
        expect(writes).toHaveBeenCalled();
      }
      expect(getAll).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ path: 'appointments/synthetic_appointment' })
      );
    }
  );

  const reason = 'legacy_candidate_requires_resync';
  it.each([
    { value: undefined, rewrite: true },
    {
      value: { status: 'pending', expectedEtag: 'synthetic_etag' },
      rewrite: false
    },
    { value: { status: 'pending' }, rewrite: false },
    {
      value: { status: 'superseded', supersededReason: reason },
      rewrite: true
    },
    {
      value: {
        status: 'superseded',
        supersededReason: reason,
        expectedEtag: null
      },
      rewrite: true
    },
    {
      value: {
        status: 'superseded',
        supersededReason: reason,
        expectedEtag: ''
      },
      rewrite: true
    },
    {
      value: {
        status: 'superseded',
        supersededReason: reason,
        expectedEtag: '  '
      },
      rewrite: true
    },
    {
      value: {
        status: 'superseded',
        supersededReason: 'unrelated_operator_action',
        expectedEtag: null
      },
      rewrite: false
    },
    {
      value: {
        status: 'superseded',
        supersededReason: reason,
        expectedEtag: 'synthetic_etag'
      },
      rewrite: false
    }
  ])(
    'preserves candidate regeneration decisions: %j',
    async ({ value, rewrite }: { value: unknown; rewrite: boolean }) => {
      const store = candidateTransaction(value);
      await expect(
        store.repository.commitSync(commit)
      ).resolves.toBeUndefined();
      const candidateWrites = store.writes.mock.calls.filter(
        ([ref]: [{ path: string }, unknown]) =>
          ref.path === 'calendar_pilot_candidates/synthetic_candidate'
      );
      expect(candidateWrites).toHaveLength(rewrite ? 1 : 0);
      if (rewrite)
        expect(candidateWrites[0]?.[1]).toMatchObject({
          status: 'pending',
          expectedEtag: 'synthetic_etag'
        });
    }
  );

  it.each([
    null,
    [],
    { schemaVersion: 1, status: 'pending' },
    { schemaVersion: 2, status: 'pending' },
    { status: 'unknown' },
    { status: 12 },
    { status: 'superseded', supersededReason: reason, expectedEtag: 12 },
    { status: 'pending', expectedEtag: {} },
    { status: 'superseded', supersededReason: false }
  ])(
    'leaves a corrupt candidate as stored and commits the rest: %j',
    async (value: unknown) => {
      const warn = vi
        .spyOn(console, 'warn')
        .mockImplementation(() => undefined);
      const store = candidateTransaction(value);
      await expect(
        store.repository.commitSync(commit)
      ).resolves.toBeUndefined();
      const paths = store.writes.mock.calls.map(
        ([ref]: [{ path: string }, unknown]) => ref.path
      );
      expect(paths).not.toContain(
        'calendar_pilot_candidates/synthetic_candidate'
      );
      expect(paths.length).toBeGreaterThan(0);
      expect(String(warn.mock.calls[0]?.[0])).toContain(
        'calendar_sync_candidate_unreadable'
      );
      warn.mockRestore();
    }
  );
});

describe('CAL-PILOT worker mirror read', () => {
  function mirrorStore(data: unknown) {
    const query = {
      where: () => query,
      limit: () => query,
      get: () => Promise.resolve({ empty: false, docs: [{ data: () => data }] })
    };
    const db = { collection: () => query } as unknown as Firestore;
    return new FirestoreCalendarSyncRepository(db, 'synthetic'.repeat(8));
  }

  it('keeps what still parses of an unreadable stored mirror', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(
      mirrorStore({
        mirrorId: 7,
        etag: 'etag-1',
        externalStatus: 'cancelled',
        linkId: 'appointment_001',
        localDirty: false
      }).findMirror('synthetic_source', 'event_1')
    ).resolves.toMatchObject({
      unreadable: true,
      externalEventId: 'event_1',
      etag: 'etag-1',
      externalStatus: 'cancelled',
      linkId: 'appointment_001',
      parsed: { ok: false },
      localDirty: false
    });
    expect(String(warn.mock.calls[0]?.[0])).toContain(
      'calendar_sync_mirror_unreadable'
    );
    warn.mockRestore();
  });

  it.each([null, [], { mirrorId: 7 }])(
    'never mistakes a fully unreadable mirror for an unseen event: %j',
    async (data) => {
      const warn = vi
        .spyOn(console, 'warn')
        .mockImplementation(() => undefined);
      await expect(
        mirrorStore(data).findMirror('synthetic_source', 'event_1')
      ).resolves.toMatchObject({
        unreadable: true,
        etag: '',
        externalStatus: 'confirmed',
        localDirty: true
      });
      warn.mockRestore();
    }
  );

  it('sends an event to review when its linked pilot record is unreadable', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const db = {
      collection: () => ({
        doc: () => ({
          get: () =>
            Promise.resolve({
              exists: true,
              updateTime: { seconds: 5, nanoseconds: 6 },
              data: () => ({ appointmentId: 42, patientCode: 'A17' })
            })
        })
      })
    } as unknown as Firestore;
    await expect(
      new FirestoreCalendarSyncRepository(
        db,
        'synthetic'.repeat(8)
      ).matchesManagedProjection('appointment_001', {
        ok: false,
        errors: ['title_missing']
      })
    ).resolves.toEqual({
      matches: false,
      unreadable: true,
      readVersion: { seconds: 5, nanoseconds: 6 }
    });
    expect(String(warn.mock.calls[0]?.[0])).not.toContain('A17');
    warn.mockRestore();
  });

  describe('the busy time adopted under a link', () => {
    const adopted = {
      projectionId: 'block_1',
      kind: 'busy',
      displayLabel: '忙碌：會議',
      startsAt: '2030-01-02T06:00:00.000Z',
      endsAt: '2030-01-02T07:00:00.000Z',
      sourceVersion: 1,
      bookingKind: null,
      serviceId: null,
      busyReason: 'meeting'
    };
    const load = (data: unknown) =>
      new FirestoreCalendarSyncRepository(
        {
          collection: () => ({
            doc: () => ({
              get: () =>
                Promise.resolve({
                  exists: data !== undefined,
                  data: () => data
                })
            })
          })
        } as unknown as Firestore,
        'synthetic'.repeat(8)
      ).loadAdoptedBusy('block_1');

    it('is read back as the clinic stored it', async () => {
      await expect(load(adopted)).resolves.toEqual({
        ok: true,
        kind: 'busy',
        busyReason: 'meeting',
        displayLabel: '忙碌：會議',
        startsAt: '2030-01-02T06:00:00.000Z',
        endsAt: '2030-01-02T07:00:00.000Z'
      });
    });

    it('is absent once released, which an adopted booking is not', async () => {
      await expect(load(undefined)).resolves.toBe('absent');
      await expect(
        load({ ...adopted, kind: 'appointment', busyReason: null })
      ).resolves.toBeUndefined();
    });

    it('is told apart, with a warning, when the record is unreadable', async () => {
      const warn = vi
        .spyOn(console, 'warn')
        .mockImplementation(() => undefined);
      await expect(load({ ...adopted, startsAt: 7 })).resolves.toBe(
        'unreadable'
      );
      expect(String(warn.mock.calls[0]?.[0])).toContain(
        'calendar_sync_projection_unreadable'
      );
      warn.mockRestore();
    });
  });
});

describe('one unreadable clinic appointment in a sync batch', () => {
  const NOW = '2030-01-02T00:00:00Z';
  const APPOINTMENT = 'synthetic_appointment_broken';
  const broken = calendarEventIdForAppointment(APPOINTMENT);
  const event = (id: string, status: 'confirmed' | 'cancelled') => ({
    id,
    etag: `"${id}-v2"`,
    status,
    summary: '[預約] A17｜初診｜止鼾',
    start: { dateTime: '2030-01-03T14:00:00+08:00' },
    end: { dateTime: '2030-01-03T14:30:00+08:00' }
  });

  /** In-memory synthetic Firestore with per-document update versions. */
  function memory() {
    const store = new Map<string, Record<string, unknown>>();
    const versions = new Map<string, number>();
    const set = (path: string, data: Record<string, unknown>) => {
      store.set(path, data);
      versions.set(path, (versions.get(path) ?? 0) + 1);
    };
    const snapshot = (path: string) => ({
      id: path.slice(path.indexOf('/') + 1),
      exists: store.has(path),
      data: () => store.get(path),
      updateTime: store.has(path)
        ? { seconds: versions.get(path) ?? 0, nanoseconds: 0 }
        : undefined
    });
    const query = (name: string) => {
      const self = {
        where: () => self,
        limit: () => self,
        select: () => self,
        get: () => {
          const docs =
            name === 'calendar_pilot_patients' ? [{ id: 'A17' }] : [];
          return Promise.resolve({ empty: docs.length === 0, docs });
        },
        doc: (id: string) => {
          const path = `${name}/${id}`;
          return { path, get: () => Promise.resolve(snapshot(path)) };
        }
      };
      return self;
    };
    type Ref = { path: string };
    const write = (ref: Ref, data: Record<string, unknown>) =>
      set(ref.path, data);
    const db = {
      collection: query,
      runTransaction: (run: (transaction: unknown) => Promise<unknown>) =>
        run({
          get: (ref: Ref) => Promise.resolve(snapshot(ref.path)),
          getAll: (...refs: Ref[]) =>
            Promise.resolve(refs.map((ref) => snapshot(ref.path))),
          set: write,
          create: write,
          update: (ref: Ref, data: Record<string, unknown>) =>
            set(ref.path, { ...store.get(ref.path), ...data })
        })
    } as unknown as Firestore;
    set('calendar_pilot_configuration/active', {
      activeSourceId: 'synthetic_source',
      version: 1,
      expiresAt: '2030-01-03T00:00:00Z'
    });
    set('calendar_pilot_sources/synthetic_source', {
      syncToken: 'synthetic_old_token',
      lastFullSyncAt: NOW
    });
    set(`appointments/${APPOINTMENT}`, { status: 'confirmed' });
    return { db, store, set };
  }

  const sync = (
    db: Firestore,
    events: ExternalCalendarEvent[],
    repository = new FirestoreCalendarSyncRepository(db, 'synthetic'.repeat(8))
  ) =>
    new CalendarSyncEngine(
      {
        listEvents: () =>
          Promise.resolve({
            events,
            nextSyncToken: 'synthetic_next_token'
          })
      },
      repository
    ).run(NOW);
  const candidates = (store: Map<string, Record<string, unknown>>) =>
    [...store]
      .filter(([path]) => path.startsWith('calendar_pilot_candidates/'))
      .map(([, data]) => data);

  it.each(['confirmed', 'cancelled'] as const)(
    'commits the others, advances the token and sends the %s event to unmatched',
    async (status) => {
      const warn = vi
        .spyOn(console, 'warn')
        .mockImplementation(() => undefined);
      const { db, store } = memory();

      await expect(
        sync(db, [
          event(broken, status),
          event('syntheticnormal1', 'confirmed')
        ])
      ).resolves.toMatchObject({ candidates: 2, malformed: 1 });

      expect(
        store.get('calendar_pilot_sources/synthetic_source')
      ).toMatchObject({ syncToken: 'synthetic_next_token' });
      expect(candidates(store)).toEqual([
        expect.objectContaining({ kind: 'unmatched', status: 'unmatched' }),
        expect.objectContaining({ kind: 'create_appointment' })
      ]);
      expect(
        warn.mock.calls.map(([line]) => JSON.parse(line as string))
      ).toEqual([
        expect.objectContaining({
          event: 'calendar_sync_clinic_appointment_unreadable',
          appointmentId: APPOINTMENT
        })
      ]);
      warn.mockRestore();
    }
  );

  it('opens no card for an event that is still exactly what the clinic wrote', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { db, store } = memory();
    const written = {
      ...event(broken, 'confirmed'),
      extendedProperties: buildClinicCalendarEventBody({
        eventId: broken,
        appointmentId: APPOINTMENT,
        appointmentStatus: 'confirmed',
        bookingKind: 'initial',
        startsAt: '2030-01-03T06:00:00.000Z',
        endsAt: '2030-01-03T06:30:00.000Z',
        colorId: '1',
        clinicName: '合成診所',
        clinicAddress: '合成地址',
        correlationId: 'synthetic_correlation'
      }).extendedProperties
    };

    await expect(sync(db, [written])).resolves.toMatchObject({
      candidates: 0,
      malformed: 1
    });
    expect(candidates(store)).toEqual([]);

    const moved = {
      ...written,
      etag: '"moved"',
      start: { dateTime: '2030-01-03T15:00:00+08:00' },
      end: { dateTime: '2030-01-03T15:30:00+08:00' }
    };
    const other = memory();
    await expect(sync(other.db, [moved])).resolves.toMatchObject({
      candidates: 1
    });
    expect(candidates(other.store)).toEqual([
      expect.objectContaining({ kind: 'unmatched' })
    ]);
    warn.mockRestore();
  });

  it('does not hand a legacy link to an unreadable clinic appointment', async () => {
    const { db, store } = memory();
    await sync(db, [
      {
        ...event('syntheticlegacy1', 'confirmed'),
        extendedProperties: { private: { beauessenceLinkId: APPOINTMENT } }
      }
    ]);
    expect(candidates(store)).toEqual([
      expect.objectContaining({ kind: 'unmatched', appointmentId: null })
    ]);
  });

  it('refuses the commit when the unreadable record changes after it was read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { db, store, set } = memory();
    const repository = new FirestoreCalendarSyncRepository(
      db,
      'synthetic'.repeat(8)
    );
    const commit = repository.commitSync.bind(repository);
    vi.spyOn(repository, 'commitSync').mockImplementation((batch) => {
      set(`appointments/${APPOINTMENT}`, { status: 'cancelled' });
      return commit(batch);
    });

    await expect(
      sync(db, [event(broken, 'confirmed')], repository)
    ).rejects.toThrow('Calendar appointment changed before sync commit.');
    expect(candidates(store)).toEqual([]);
    warn.mockRestore();
  });
});
