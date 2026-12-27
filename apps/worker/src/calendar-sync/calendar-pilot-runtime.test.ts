import { once } from 'node:events';
import type { AddressInfo } from 'node:net';

import {
  Timestamp,
  type DocumentSnapshot,
  type Firestore
} from 'firebase-admin/firestore';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SharedMaintenanceControl } from '@beauessence/domain/maintenance-control.node';
import { syntheticOpenMaintenanceControl } from '../../../../tests/helpers/synthetic-maintenance.js';

import { CalendarError } from '../calendar-port.js';
import {
  GoogleCalendarEventReader,
  GoogleCalendarEventWriter,
  GoogleCalendarSyncError,
  type CalendarWriteEvent
} from './google-sync-client.js';
import { deletionEtag } from './deletion-etag.js';
import {
  assertExpectedMirrorEtag,
  CalendarPilotRuntime,
  claimCalendarPilotJobs,
  classifyCalendarPilotJobFailure,
  C1_SYNTHETIC_CALENDAR_SOURCE_ID,
  calendarWriteEventForAppointment,
  calendarWriteEventForMirror,
  resolveCalendarPilotRuntimeConfiguration
} from './calendar-pilot-runtime.js';
import { calendarEventId } from './calendar-pilot-event-id.js';
import { createCalendarPilotServer } from './calendar-pilot-main.js';
import { FirestoreCalendarSyncRepository } from './firestore-calendar-sync.repository.js';
import { CalendarSyncEngine } from './sync-engine.js';
import { runCalendarPilotFullScanRound } from './calendar-pilot-full-scan.js';
import { CalendarPilotLeaseLostError } from './calendar-pilot-worker-lease.js';

type FullScanModule = typeof import('./calendar-pilot-full-scan.js');

// Pass-through; a test may replace one round to drive the reconciler's writer.
vi.mock('./calendar-pilot-full-scan.js', async (importOriginal) => {
  const actual = await importOriginal<FullScanModule>();
  return {
    ...actual,
    runCalendarPilotFullScanRound: vi.fn(actual.runCalendarPilotFullScanRound)
  };
});

describe('calendar pilot preflight fresh clock admission', () => {
  afterEach(() => vi.restoreAllMocks());

  function setup(now: string) {
    const owner = 'synthetic_worker';
    const configuration = {
      activeSourceId: C1_SYNTHETIC_CALENDAR_SOURCE_ID,
      version: 0,
      expiresAt: '2028-03-02T00:00:00Z',
      inboundEnabled: true,
      outboundEnabled: true,
      workerLeaseOwner: owner,
      workerLeaseExpiresAt: '2028-03-01T00:00:00Z'
    };
    const snapshot = { exists: true, data: () => configuration };
    const transaction = {
      get: vi.fn(() => Promise.resolve(snapshot)),
      set: vi.fn()
    };
    const collection = vi.fn(() => ({
      doc: (id: string) => ({ id, get: () => Promise.resolve(snapshot) }),
      where: () => ({
        select: () => ({ get: () => Promise.resolve({ docs: [] }) })
      })
    }));
    const db = {
      collection,
      runTransaction: vi.fn((callback: (value: never) => unknown) =>
        Promise.resolve(callback(transaction as never))
      )
    } as unknown as Firestore;
    const reader = vi
      .spyOn(GoogleCalendarEventReader.prototype, 'listEvents')
      .mockResolvedValue({ events: [] });
    const writer = vi
      .spyOn(GoogleCalendarEventWriter.prototype, 'verifyWriteAccess')
      .mockResolvedValue(undefined);
    const clock = vi.fn(() => now).mockReturnValueOnce('2028-02-29T00:00:00Z');
    const monotonic = vi.fn(() => 1_000);
    const lease = {
      owner,
      generation: 0,
      now: clock,
      dispatch: { pending: 0 },
      timing: { wall: Date.parse('2028-02-29T00:00:00Z'), monotonic: 1_000 }
    };
    const runtime = new CalendarPilotRuntime(
      db,
      {
        CALENDAR_PILOT_RUNTIME_MODE: 'C1_SYNTHETIC_ADC',
        GOOGLE_CLOUD_PROJECT: 'beauessence-clinic-stg-c1a01',
        CALENDAR_PILOT_PSEUDONYM_KEY: 'p'.repeat(32),
        GOOGLE_CALENDAR_AUTH: 'CLOUD_ADC',
        GOOGLE_CALENDAR_ID: 'synthetic-calendar-id'
      },
      undefined,
      undefined,
      monotonic
    );
    return {
      admit: () => runtime['withLease'](lease),
      preflight: () =>
        runtime['preflight'](
          {
            kind: 'calendar_source_preflight',
            status: 'processing',
            sourceId: C1_SYNTHETIC_CALENDAR_SOURCE_ID
          },
          { id: 'synthetic_preflight' } as DocumentSnapshot,
          lease
        ),
      collection,
      transaction,
      reader,
      writer,
      clock,
      monotonic,
      configuration,
      runtime,
      lease
    };
  }

  it('counts events the reader could not read as invalid in the preflight', async () => {
    const store = setup('2028-02-29T00:00:30Z');
    store.reader.mockResolvedValue({ events: [], malformedEvents: 2 });
    await store.preflight();
    expect(store.transaction.set).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ scannedEvents: 2, invalidEvents: 2 }),
      { merge: true }
    );
  });

  it.each([
    'https://www.googleapis.com/calendar/v3/calendars/other/events',
    'https://www.googleapis.com/calendar/v3/calendars/synthetic-calendar-id/events/event/other',
    'https://www.googleapis.com/calendar/v3/calendars/synthetic-calendar-id/events/event%2Fother',
    'https://www.googleapis.com/calendar/v3/calendars/synthetic-calendar-id/eventsx',
    'https://www.googleapis.com.evil.invalid/calendar/v3/calendars/synthetic-calendar-id/events',
    'http://www.googleapis.com/calendar/v3/calendars/synthetic-calendar-id/events',
    'https://user@www.googleapis.com/calendar/v3/calendars/synthetic-calendar-id/events'
  ])('rejects a non-allowlisted transport destination', async (url: string) => {
    const store = setup('2028-02-29T00:00:00Z');
    const transport = vi.spyOn(globalThis, 'fetch');
    await expect(
      store.runtime['guardedFetch'](store.lease)(url)
    ).rejects.toThrow(/not allowlisted/iu);
    expect(transport).not.toHaveBeenCalled();
    expect(store.transaction.get).not.toHaveBeenCalled();
  });

  it('permits only the configured event endpoint and disables redirects', async () => {
    const store = setup('2028-02-29T00:00:00Z');
    const url =
      'https://www.googleapis.com/calendar/v3/calendars/synthetic-calendar-id/events/event123';
    const transport = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}'));
    await store.runtime['guardedFetch'](store.lease)(url, {
      method: 'PATCH',
      redirect: 'follow'
    });
    expect(transport).toHaveBeenCalledExactlyOnceWith(url, {
      method: 'PATCH',
      redirect: 'error'
    });
  });

  it.each([
    { elapsed: 8_999, allowed: true },
    { elapsed: 9_000, allowed: false },
    { elapsed: 10_000, allowed: false },
    { elapsed: -1, allowed: false },
    { elapsed: Number.NaN, allowed: false }
  ])(
    'checks the monotonic dispatch cutoff: $elapsed',
    async ({ elapsed, allowed }: { elapsed: number; allowed: boolean }) => {
      const store = setup('2028-02-29T00:00:00Z');
      store.configuration.workerLeaseExpiresAt = '2028-02-29T00:00:10Z';
      store.monotonic.mockReturnValue(1_000 + elapsed);
      const transport = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response('{}'));
      const dispatch = store.runtime['guardedFetch'](store.lease)(
        'https://www.googleapis.com/calendar/v3/calendars/synthetic-calendar-id/events'
      );
      if (allowed) {
        await expect(dispatch).resolves.toMatchObject({ status: 200 });
        expect(transport).toHaveBeenCalledOnce();
      } else {
        await expect(dispatch).rejects.toThrow(/lease/iu);
        expect(transport).not.toHaveBeenCalled();
      }
    }
  );

  it('does not let a backward wall-clock adjustment extend dispatch', async () => {
    const store = setup('2028-02-28T23:59:00Z');
    store.configuration.workerLeaseExpiresAt = '2028-02-29T00:00:10Z';
    store.monotonic.mockReturnValue(10_000);
    const transport = vi.spyOn(globalThis, 'fetch');
    await expect(
      store.runtime['guardedFetch'](store.lease)(
        'https://www.googleapis.com/calendar/v3/calendars/synthetic-calendar-id/events'
      )
    ).rejects.toThrow(/lease/iu);
    expect(transport).not.toHaveBeenCalled();
  });

  it('respects the configuration expiry when it comes before the worker lease', async () => {
    const store = setup('2028-02-29T00:00:00Z');
    store.configuration.expiresAt = '2028-02-29T00:00:10Z';
    store.monotonic.mockReturnValue(10_000);
    const transport = vi.spyOn(globalThis, 'fetch');
    await expect(
      store.runtime['guardedFetch'](store.lease)(
        'https://www.googleapis.com/calendar/v3/calendars/synthetic-calendar-id/events'
      )
    ).rejects.toThrow(/lease/iu);
    expect(transport).not.toHaveBeenCalled();
  });

  it('respects the job expiry when it comes before the worker lease', async () => {
    const store = setup('2028-02-29T00:00:00Z');
    store.monotonic.mockReturnValue(10_000);
    store.transaction.get
      .mockResolvedValueOnce({ exists: true, data: () => store.configuration })
      .mockResolvedValueOnce({
        exists: true,
        data: () => ({
          status: 'processing',
          leaseOwner: 'synthetic_worker',
          leaseExpiresAt: '2028-02-29T00:00:10Z'
        })
      } as never);
    const transport = vi.spyOn(globalThis, 'fetch');
    const lease = { ...store.lease, document: { ref: {} } as DocumentSnapshot };
    await expect(
      store.runtime['guardedFetch'](lease)(
        'https://www.googleapis.com/calendar/v3/calendars/synthetic-calendar-id/events'
      )
    ).rejects.toThrow(/lease/iu);
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([
    '2028-02-30T00:00:00Z',
    '2026-02-29T00:00:00Z',
    '2028-02-29T24:00:00Z',
    '2028-02-29T00:00:00',
    '2028-02-29T08:00:00+08:00',
    'Feb 29 2028 GMT',
    '2028-02-29',
    ''
  ])(
    'rejects a fresh noncanonical clock %s after lease admission',
    async (now) => {
      const store = setup(now);
      await store.admit();
      store.collection.mockClear();
      store.transaction.get.mockClear();

      await expect(store.preflight()).rejects.toThrow(/lease/iu);
      expect(store.clock).toHaveBeenCalledTimes(2);
      expect(store.collection).not.toHaveBeenCalled();
      expect(store.transaction.get).not.toHaveBeenCalled();
      expect(store.transaction.set).not.toHaveBeenCalled();
      expect(store.reader).not.toHaveBeenCalled();
      expect(store.writer).not.toHaveBeenCalled();
    }
  );

  it.each(['2028-02-29T00:00:00Z', '2028-02-29T00:00:00.123456Z'])(
    'keeps the existing preflight window for canonical UTC %s',
    async (now) => {
      const store = setup(now);
      await store.admit();

      await expect(store.preflight()).resolves.toBeUndefined();
      expect(store.reader).toHaveBeenCalledExactlyOnceWith({
        timeMin: new Date(Date.parse(now) - 30 * 86_400_000).toISOString(),
        timeMax: new Date(Date.parse(now) + 60 * 86_400_000).toISOString()
      });
      expect(store.writer).toHaveBeenCalledExactlyOnceWith(
        'synthetic_preflight'
      );
      expect(store.transaction.set).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: 'synthetic_preflight' }),
        expect.objectContaining({ status: 'passed', completedAt: now }),
        { merge: true }
      );
    }
  );
});

describe('calendar pilot canonical runtime clock', () => {
  const environment = {
    CALENDAR_PILOT_RUNTIME_MODE: 'C1_SYNTHETIC_ADC',
    GOOGLE_CLOUD_PROJECT: 'beauessence-clinic-stg-c1a01',
    CALENDAR_PILOT_PSEUDONYM_KEY: 'p'.repeat(32),
    GOOGLE_CALENDAR_AUTH: 'CLOUD_ADC',
    GOOGLE_CALENDAR_ID: 'synthetic-calendar-id'
  };
  function setup() {
    const query = {
      doc: vi.fn(() => ({})),
      where: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      get: vi.fn(() => Promise.resolve({ docs: [] }))
    };
    const collection = vi.fn(() => query);
    const runTransaction = vi.fn(() => Promise.resolve(undefined));
    const db = { collection, runTransaction } as unknown as Firestore;
    return { db, collection, runTransaction };
  }

  it.each([
    { underMaintenance: true, expiresAtUtc: '2028-03-01T00:00:00Z' },
    undefined
  ])(
    'denies calendar work for maintenance control %j',
    async (state: unknown) => {
      const { db, collection, runTransaction } = setup();
      const readControl = vi.fn(() => Promise.resolve(state));
      const control = new SharedMaintenanceControl(
        readControl,
        () => '2028-02-29T00:00:00Z'
      );
      const runtime = new CalendarPilotRuntime(
        db,
        environment,
        () => '2028-02-29T00:00:00Z',
        control
      );

      await expect(runtime.run()).rejects.toThrow(/Maintenance/);
      expect(readControl).toHaveBeenCalledOnce();
      expect(collection).not.toHaveBeenCalled();
      expect(runTransaction).not.toHaveBeenCalled();
      expect(control.inFlightCallbacks).toBe(0);
    }
  );

  it.each([
    '2026-02-30T00:00:00Z',
    '2026-02-29T00:00:00Z',
    '2026-01-01T24:00:00Z',
    '2026-01-01T00:00:00',
    '2026-01-01T08:00:00+08:00',
    'Jan 1 2026 GMT'
  ])(
    'rejects noncanonical clock %s before lease or job access',
    async (now) => {
      const { db, collection, runTransaction } = setup();
      const runtime = new CalendarPilotRuntime(
        db,
        environment,
        () => now,
        syntheticOpenMaintenanceControl()
      );
      await expect(runtime.run()).rejects.toThrow(/lease/iu);
      await expect(
        claimCalendarPilotJobs(db, 'synthetic_worker', now)
      ).rejects.toThrow(/lease/iu);
      expect(collection).not.toHaveBeenCalled();
      expect(runTransaction).not.toHaveBeenCalled();
    }
  );

  it.each(['2028-02-29T00:00:00Z', '2028-02-29T00:00:00.123456Z'])(
    'keeps valid leap-day UTC precision %s',
    async (now) => {
      const { db, collection, runTransaction } = setup();
      const runtime = new CalendarPilotRuntime(
        db,
        environment,
        () => now,
        syntheticOpenMaintenanceControl()
      );
      await expect(runtime.run()).resolves.toEqual({
        acquired: false,
        processedJobs: 0,
        failedJobs: 0
      });
      await expect(
        claimCalendarPilotJobs(db, 'synthetic_worker', now)
      ).resolves.toEqual([]);
      expect(collection).toHaveBeenCalledWith('calendar_pilot_configuration');
      expect(collection).toHaveBeenCalledWith('calendar_pilot_outbox');
      expect(runTransaction).toHaveBeenCalledOnce();
    }
  );
});

function jobDocument(id: string, row: unknown): DocumentSnapshot {
  const ref = { id };
  return {
    id,
    ref,
    exists: true,
    data: () => row
  } as unknown as DocumentSnapshot;
}

function setupJobClaim(
  candidates: {
    readonly processing: readonly DocumentSnapshot[];
    readonly pending: readonly DocumentSnapshot[];
  },
  authoritativeRows: Readonly<Record<string, unknown>>
) {
  let queryIndex = 0;
  const collection = vi.fn(() => {
    const query = {
      where: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      get: vi.fn(() =>
        Promise.resolve({
          docs: candidates[queryIndex++ === 0 ? 'processing' : 'pending']
        })
      )
    };
    return query;
  });
  const update = vi.fn();
  const runTransaction = vi.fn((callback: (transaction: never) => unknown) =>
    Promise.resolve(
      callback({
        get: vi.fn((ref: { readonly id: string }) => {
          const row = authoritativeRows[ref.id];
          return Promise.resolve({
            exists: row !== undefined,
            ref,
            data: () => row
          });
        }),
        update
      } as never)
    )
  );
  const db = { collection, runTransaction } as unknown as Firestore;
  return { db, update, runTransaction };
}

describe('calendar pilot job UTC admission', () => {
  const owner = 'synthetic_worker';

  it.each([
    {
      name: 'claims an expired processing lease',
      leaseExpiresAt: '2025-12-31T23:59:59.000Z',
      expectedClaimCount: 1
    },
    {
      name: 'does not claim a lease renewed by the transaction read',
      leaseExpiresAt: '2026-01-01T00:00:01.000Z',
      expectedClaimCount: 0
    },
    {
      name: 'rejects a noncanonical transaction lease at the schema',
      leaseExpiresAt: '2026-01-01T08:00:00+08:00',
      expectedClaimCount: undefined
    }
  ])(
    '$name',
    async ({
      leaseExpiresAt,
      expectedClaimCount
    }: {
      leaseExpiresAt: string;
      expectedClaimCount: number | undefined;
    }) => {
      const now = '2026-01-01T00:00:00.000Z';
      const queryRow = {
        kind: 'calendar_projection_delete',
        status: 'processing',
        leaseOwner: 'previous_worker',
        leaseExpiresAt: '2025-12-31T23:59:59.000Z'
      };
      const candidate = jobDocument('processing_job', queryRow);
      const currentRow = { ...queryRow, leaseExpiresAt };
      const { db, update } = setupJobClaim(
        { processing: [candidate], pending: [] },
        { processing_job: currentRow }
      );

      if (expectedClaimCount === undefined)
        await expect(claimCalendarPilotJobs(db, owner, now)).rejects.toThrow(
          'Unreadable CAL-PILOT record.'
        );
      else
        expect(await claimCalendarPilotJobs(db, owner, now)).toHaveLength(
          expectedClaimCount
        );
      expect(update).toHaveBeenCalledTimes(expectedClaimCount ?? 0);
    }
  );

  it.each([
    {
      name: 'claims a due timestamp',
      nextAttemptAt: '2025-12-31T23:59:59.000Z',
      includeNextAttemptAt: true,
      expectedClaimCount: 1
    },
    {
      name: 'skips a future timestamp',
      nextAttemptAt: '2026-01-01T00:00:01.000Z',
      includeNextAttemptAt: true,
      expectedClaimCount: 0
    },
    {
      name: 'claims null backoff',
      nextAttemptAt: null,
      includeNextAttemptAt: true,
      expectedClaimCount: 1
    },
    {
      name: 'claims missing backoff',
      nextAttemptAt: undefined,
      includeNextAttemptAt: false,
      expectedClaimCount: 1
    },
    {
      name: 'skips an impossible date',
      nextAttemptAt: '2026-02-30T00:00:00Z',
      includeNextAttemptAt: true,
      expectedClaimCount: 0
    },
    {
      name: 'skips an offset timestamp',
      nextAttemptAt: '2026-01-01T08:00:00+08:00',
      includeNextAttemptAt: true,
      expectedClaimCount: 0
    },
    {
      name: 'skips a legacy date string',
      nextAttemptAt: 'Jan 1 2026 GMT',
      includeNextAttemptAt: true,
      expectedClaimCount: 0
    }
  ])(
    '$name without updating a rejected candidate',
    async ({
      nextAttemptAt,
      includeNextAttemptAt,
      expectedClaimCount
    }: {
      nextAttemptAt: string | null | undefined;
      includeNextAttemptAt: boolean;
      expectedClaimCount: number;
    }) => {
      const row = {
        kind: 'calendar_projection_delete',
        status: 'pending',
        ...(includeNextAttemptAt ? { nextAttemptAt } : {})
      };
      const candidate = jobDocument('pending_job', row);
      const { db, update } = setupJobClaim(
        { processing: [], pending: [candidate] },
        { pending_job: row }
      );

      expect(
        await claimCalendarPilotJobs(db, owner, '2026-01-01T00:00:00.000Z')
      ).toHaveLength(expectedClaimCount);
      expect(update).toHaveBeenCalledTimes(expectedClaimCount);
    }
  );

  it.each([
    {
      name: 'future backoff',
      nextAttemptAt: '2026-01-01T00:00:01.000Z'
    },
    { name: 'malformed backoff', nextAttemptAt: 'Jan 1 2026 GMT' }
  ])(
    'rechecks a due query snapshot against a transaction with $name',
    async ({ nextAttemptAt }: { nextAttemptAt: string }) => {
      const queryRow = {
        kind: 'calendar_projection_delete',
        status: 'pending',
        nextAttemptAt: '2025-12-31T23:59:59.000Z'
      };
      const candidate = jobDocument('pending_job', queryRow);
      const { db, update, runTransaction } = setupJobClaim(
        { processing: [], pending: [candidate] },
        {
          pending_job: {
            ...queryRow,
            nextAttemptAt
          }
        }
      );

      await expect(
        claimCalendarPilotJobs(db, owner, '2026-01-01T00:00:00.000Z')
      ).resolves.toEqual([]);
      expect(runTransaction).toHaveBeenCalledOnce();
      expect(update).not.toHaveBeenCalled();
    }
  );

  it('writes the established lease shape for a real leap-day candidate', async () => {
    const now = '2028-02-29T23:58:59.987654321Z';
    const row = {
      kind: 'calendar_projection_delete',
      status: 'pending',
      nextAttemptAt: '2028-02-29T23:58:59.000Z'
    };
    const candidate = jobDocument('pending_job', row);
    const { db, update } = setupJobClaim(
      { processing: [], pending: [candidate] },
      { pending_job: row }
    );

    expect(await claimCalendarPilotJobs(db, owner, now)).toHaveLength(1);
    expect(update).toHaveBeenCalledOnce();
    expect(update).toHaveBeenCalledWith(candidate.ref, {
      status: 'processing',
      leaseOwner: owner,
      leaseExpiresAt: '2028-03-01T00:02:59.987Z'
    });
  });
});

describe('calendar pilot runtime configuration', () => {
  const pseudonymKey = 'p'.repeat(32);

  it('uses one synthetic Calendar through keyless ADC in C1', () => {
    expect(
      resolveCalendarPilotRuntimeConfiguration({
        CALENDAR_PILOT_RUNTIME_MODE: 'C1_SYNTHETIC_ADC',
        GOOGLE_CLOUD_PROJECT: 'beauessence-clinic-stg-c1a01',
        CALENDAR_PILOT_PSEUDONYM_KEY: pseudonymKey,
        GOOGLE_CALENDAR_AUTH: 'CLOUD_ADC',
        GOOGLE_CALENDAR_ID: 'synthetic-calendar-id'
      })
    ).toEqual({
      auth: 'cloud_adc',
      pseudonymKey,
      sources: {
        [C1_SYNTHETIC_CALENDAR_SOURCE_ID]: {
          calendarId: 'synthetic-calendar-id'
        }
      }
    });
  });

  it('refuses user-managed service-account credentials in C1', () => {
    expect(() =>
      resolveCalendarPilotRuntimeConfiguration({
        CALENDAR_PILOT_RUNTIME_MODE: 'C1_SYNTHETIC_ADC',
        GOOGLE_CLOUD_PROJECT: 'beauessence-clinic-stg-c1a01',
        CALENDAR_PILOT_PSEUDONYM_KEY: pseudonymKey,
        GOOGLE_CALENDAR_AUTH: 'CLOUD_ADC',
        GOOGLE_CALENDAR_ID: 'synthetic-calendar-id',
        GOOGLE_SERVICE_ACCOUNT_JSON: 'forbidden-secret'
      })
    ).toThrow(/forbids user-managed/u);
  });

  it('fails closed when the pseudonym key is missing or short', () => {
    expect(() =>
      resolveCalendarPilotRuntimeConfiguration({
        CALENDAR_PILOT_RUNTIME_MODE: 'C1_SYNTHETIC_ADC',
        GOOGLE_CLOUD_PROJECT: 'beauessence-clinic-stg-c1a01',
        CALENDAR_PILOT_PSEUDONYM_KEY: 'short',
        GOOGLE_CALENDAR_AUTH: 'CLOUD_ADC',
        GOOGLE_CALENDAR_ID: 'synthetic-calendar-id'
      })
    ).toThrow(/at least 32/u);
  });

  it('refuses C1 mode outside the isolated project and unknown modes', () => {
    expect(() =>
      resolveCalendarPilotRuntimeConfiguration({
        CALENDAR_PILOT_RUNTIME_MODE: 'C1_SYNTHETIC_ADC',
        CALENDAR_PILOT_PSEUDONYM_KEY: pseudonymKey,
        GOOGLE_CLOUD_PROJECT: 'beauessence-clinic-staging',
        GOOGLE_CALENDAR_AUTH: 'CLOUD_ADC',
        GOOGLE_CALENDAR_ID: 'synthetic-calendar-id'
      })
    ).toThrow(/isolated C1 project/u);
    expect(() =>
      resolveCalendarPilotRuntimeConfiguration({
        CALENDAR_PILOT_RUNTIME_MODE: 'unknown',
        CALENDAR_PILOT_PSEUDONYM_KEY: pseudonymKey
      })
    ).toThrow(/Unknown Calendar pilot runtime mode/u);
  });
});

describe('calendar projection restore', () => {
  it('restores the original event from the confirmed appointment source of truth', () => {
    const appointmentId = 'appointment_001';
    const mirror = {
      externalEventId: 'linked_external_event_77',
      etag: '"etag-001"',
      linkId: appointmentId,
      parsed: {
        ok: true as const,
        kind: 'appointment' as const,
        patientCode: 'A18',
        bookingKind: 'follow_up' as const,
        serviceId: 'service_aesthetic' as const,
        displayLabel: 'A18，複診，美學',
        startsAt: '2030-01-02T04:30:00.000Z',
        endsAt: '2030-01-02T05:00:00.000Z'
      }
    };

    expect(
      calendarWriteEventForAppointment(
        mirror,
        {
          appointmentId,
          status: 'confirmed',
          patientCode: 'A17',
          bookingKind: 'initial',
          serviceId: 'service_snoring',
          startsAt: '2030-01-02T04:00:00.000Z',
          endsAt: '2030-01-02T04:30:00.000Z'
        },
        appointmentId
      )
    ).toEqual({
      eventId: 'linked_external_event_77',
      title: '[預約] A17｜初診｜止鼾',
      transparency: 'opaque',
      startsAt: '2030-01-02T04:00:00.000Z',
      endsAt: '2030-01-02T04:30:00.000Z',
      linkId: appointmentId
    });
  });

  it('restores a cancelled appointment as its free 取消 event, never as a busy one', () => {
    const appointmentId = 'appointment_001';
    const mirror = {
      externalEventId: 'linked_external_event_77',
      etag: '"etag-001"',
      linkId: appointmentId,
      parsed: {
        ok: true as const,
        kind: 'appointment' as const,
        patientCode: 'A17',
        bookingKind: 'initial' as const,
        serviceId: 'service_snoring' as const,
        displayLabel: 'A17，初診，止鼾',
        startsAt: '2030-01-02T04:00:00.000Z',
        endsAt: '2030-01-02T04:30:00.000Z'
      }
    };
    expect(
      calendarWriteEventForAppointment(
        mirror,
        {
          appointmentId,
          status: 'cancelled',
          patientCode: 'A17',
          bookingKind: 'initial',
          serviceId: 'service_snoring',
          startsAt: '2030-01-02T04:00:00.000Z',
          endsAt: '2030-01-02T04:30:00.000Z'
        },
        appointmentId
      )
    ).toMatchObject({
      title: '取消｜[預約] A17｜初診｜止鼾',
      transparency: 'transparent'
    });
  });

  it('fails closed when the SoT appointment is missing, unreadable, or linked elsewhere', () => {
    const appointmentId = 'appointment_001';
    const mirror = {
      externalEventId: 'linked_external_event_77',
      etag: '"etag-001"',
      linkId: appointmentId,
      parsed: {
        ok: true as const,
        kind: 'appointment' as const,
        patientCode: 'A17',
        bookingKind: 'initial' as const,
        serviceId: 'service_snoring' as const,
        displayLabel: 'A17，初診，止鼾',
        startsAt: '2030-01-02T04:30:00.000Z',
        endsAt: '2030-01-02T05:00:00.000Z'
      }
    };
    const confirmed = {
      appointmentId,
      status: 'confirmed',
      patientCode: 'A17',
      bookingKind: 'initial',
      serviceId: 'service_snoring',
      startsAt: '2030-01-02T04:00:00.000Z',
      endsAt: '2030-01-02T04:30:00.000Z'
    };

    expect(() =>
      calendarWriteEventForAppointment(mirror, undefined, appointmentId)
    ).toThrow(/link is invalid/u);
    expect(() =>
      calendarWriteEventForAppointment(
        mirror,
        { ...confirmed, status: 'unknown' },
        appointmentId
      )
    ).toThrow(/missing or changed/u);
    expect(() =>
      calendarWriteEventForAppointment(
        { ...mirror, linkId: 'another_appointment' },
        confirmed,
        appointmentId
      )
    ).toThrow(/link is invalid/u);
  });

  it('fails closed on mirror ETag drift before updating an existing event', () => {
    const mirror = {
      externalEventId: 'linked_external_event_77',
      etag: '"etag-002"',
      parsed: {
        ok: true as const,
        kind: 'appointment' as const,
        patientCode: 'A17',
        bookingKind: 'initial' as const,
        serviceId: 'service_snoring' as const,
        displayLabel: 'A17，初診，止鼾',
        startsAt: '2030-01-02T04:30:00.000Z',
        endsAt: '2030-01-02T05:00:00.000Z'
      }
    };
    expect(() => assertExpectedMirrorEtag(mirror, '"etag-001"')).toThrow(
      /version is stale/u
    );
    expect(() => assertExpectedMirrorEtag(mirror, undefined)).toThrow(
      /version is stale/u
    );
  });

  it('updates the original event and adds only the private opaque link', () => {
    expect(
      calendarWriteEventForMirror(
        {
          externalEventId: 'original_google_event',
          etag: '"etag-001"',
          linkId: 'projection_001',
          parsed: {
            ok: true,
            kind: 'appointment',
            patientCode: 'A17',
            bookingKind: 'initial',
            serviceId: 'service_snoring',
            displayLabel: 'A17，初診，止鼾',
            startsAt: '2026-09-02T06:00:00.000Z',
            endsAt: '2026-09-02T06:30:00.000Z'
          }
        },
        'fallback_link'
      )
    ).toEqual({
      eventId: 'original_google_event',
      title: '[預約] A17｜初診｜止鼾',
      startsAt: '2026-09-02T06:00:00.000Z',
      endsAt: '2026-09-02T06:30:00.000Z',
      linkId: 'projection_001'
    });
  });

  it('preserves all-day and cross-day busy metadata', () => {
    expect(
      calendarWriteEventForMirror(
        {
          externalEventId: 'original_busy_event',
          etag: '"etag-002"',
          parsed: {
            ok: true,
            kind: 'busy',
            busyReason: 'leave',
            displayLabel: '忙碌：休假',
            startsAt: '2026-09-01T16:00:00.000Z',
            endsAt: '2026-09-03T16:00:00.000Z',
            allDay: true,
            startDate: '2026-09-02',
            endDate: '2026-09-04'
          }
        },
        'mirror_001'
      )
    ).toEqual({
      eventId: 'original_busy_event',
      title: '[忙碌] 休假',
      allDay: true,
      startDate: '2026-09-02',
      endDate: '2026-09-04',
      linkId: 'mirror_001'
    });
  });
});

describe('calendar pilot reconciliation conflict audit', () => {
  it('records a persisting conflict once, not on every reconciliation', async () => {
    const owner = 'synthetic_worker';
    const configuration = {
      activeSourceId: C1_SYNTHETIC_CALENDAR_SOURCE_ID,
      version: 0,
      expiresAt: '2028-03-02T00:00:00Z',
      inboundEnabled: true,
      outboundEnabled: true,
      workerLeaseOwner: owner,
      workerLeaseExpiresAt: '2028-03-01T00:00:00Z'
    };
    const audits = new Map<string, unknown>();
    const reference = (collection: string, id: string) => ({
      collection,
      id,
      get: () =>
        Promise.resolve(
          collection === 'calendar_pilot_configuration'
            ? { exists: true, data: () => configuration }
            : { exists: audits.has(id), data: () => audits.get(id) }
        )
    });
    const transaction = {
      get: (ref: { get: () => Promise<unknown> }) => ref.get(),
      create: (ref: { id: string }, data: unknown) => {
        if (audits.has(ref.id)) throw new Error('ALREADY_EXISTS');
        audits.set(ref.id, data);
      }
    };
    const db = {
      collection: (name: string) => ({
        doc: (id: string) => reference(name, id)
      }),
      runTransaction: (callback: (value: never) => unknown) =>
        Promise.resolve(callback(transaction as never))
    } as unknown as Firestore;
    const runtime = new CalendarPilotRuntime(
      db,
      {
        CALENDAR_PILOT_RUNTIME_MODE: 'C1_SYNTHETIC_ADC',
        GOOGLE_CLOUD_PROJECT: 'beauessence-clinic-stg-c1a01',
        CALENDAR_PILOT_PSEUDONYM_KEY: 'p'.repeat(32),
        GOOGLE_CALENDAR_AUTH: 'CLOUD_ADC',
        GOOGLE_CALENDAR_ID: 'synthetic-calendar-id'
      },
      undefined,
      undefined,
      () => 1_000
    );
    const lease = {
      owner,
      generation: 0,
      now: () => '2028-02-29T00:00:00Z',
      dispatch: { pending: 0 },
      timing: { wall: Date.parse('2028-02-29T00:00:00Z'), monotonic: 1_000 }
    };
    const record = (id: string) =>
      runtime['recordConflictAudit'](lease, 'source_a', 0, id);
    await record('mirror_1');
    await record('mirror_1');
    await record('mirror_2');
    expect(audits.size).toBe(2);
  });
});

describe('calendar pilot lease health restore', () => {
  function liveConfiguration(health: string) {
    const configuration: Record<string, unknown> = {
      activeSourceId: C1_SYNTHETIC_CALENDAR_SOURCE_ID,
      version: 0,
      expiresAt: '2099-01-01T00:00:00.000Z',
      inboundEnabled: true,
      outboundEnabled: true,
      workerLeaseOwner: null,
      workerLeaseExpiresAt: null,
      health
    };
    const ref = {};
    const transaction = {
      get: () =>
        Promise.resolve({ exists: true, data: () => ({ ...configuration }) }),
      update: (_ref: unknown, fields: Record<string, unknown>) =>
        Object.assign(configuration, fields)
    };
    const db = {
      collection: () => ({ doc: () => ref }),
      runTransaction: (callback: (value: never) => unknown) =>
        Promise.resolve(callback(transaction as never))
    } as unknown as Firestore;
    const runtime = new CalendarPilotRuntime(db, {
      CALENDAR_PILOT_RUNTIME_MODE: 'C1_SYNTHETIC_ADC',
      GOOGLE_CLOUD_PROJECT: 'beauessence-clinic-stg-c1a01',
      CALENDAR_PILOT_PSEUDONYM_KEY: 'p'.repeat(32),
      GOOGLE_CALENDAR_AUTH: 'CLOUD_ADC',
      GOOGLE_CALENDAR_ID: 'synthetic-calendar-id'
    });
    return { configuration, runtime };
  }

  it('puts health back after a reconciliation lease, which has no sync commit', async () => {
    const { configuration, runtime } = liveConfiguration('healthy');
    await runtime['acquire']('owner_1', '2026-11-22T00:00:00.000Z');
    expect(configuration['health']).toBe('syncing');
    await runtime['release']('owner_1', true);
    expect(configuration['workerLeaseOwner']).toBeNull();
    expect(configuration['health']).toBe('healthy');
  });

  it('does not launder a syncing left by an earlier failed run', async () => {
    const { configuration, runtime } = liveConfiguration('syncing');
    await runtime['acquire']('owner_1', '2026-11-22T00:00:00.000Z');
    await runtime['release']('owner_1', true);
    expect(configuration['health']).toBe('syncing');
  });

  it('keeps a health value the lease holder wrote itself', async () => {
    const { configuration, runtime } = liveConfiguration('healthy');
    await runtime['acquire']('owner_1', '2026-11-22T00:00:00.000Z');
    configuration['health'] = 'degraded';
    await runtime['release']('owner_1', true);
    expect(configuration['health']).toBe('degraded');
  });
});

describe('calendar pilot lease after a failed Calendar request', () => {
  const NOW = '2026-12-02T01:00:00.000Z';
  const LINK = 'synthetic_appt_1';

  afterEach(() => vi.restoreAllMocks());

  /** In-memory synthetic Firestore: equality filters only, writes apply at once. */
  function memoryFirestore(initial: Record<string, Record<string, unknown>>) {
    const store = new Map(
      Object.entries(initial).map(([path, data]) => [path, { ...data }])
    );
    const failingCollections = new Map<string, Error>();
    const ref = (path: string) => ({ id: path.split('/')[1] ?? '', path });
    const snap = (target: { id: string; path: string }) => {
      const data = store.get(target.path);
      return {
        id: target.id,
        ref: target,
        exists: data !== undefined,
        data: () => (data === undefined ? undefined : { ...data })
      };
    };
    interface Query {
      where(field: string, op: string, value: unknown): Query;
      orderBy(): Query;
      limit(): Query;
      startAfter(): Query;
      select(): Query;
      get(): Promise<{ docs: ReturnType<typeof snap>[]; size: number }>;
    }
    const query = (
      name: string,
      filters: readonly (readonly [string, unknown])[]
    ): Query => {
      const same = () => query(name, filters);
      return {
        where: (field, op, value) =>
          query(name, op === '==' ? [...filters, [field, value]] : filters),
        orderBy: same,
        limit: same,
        startAfter: same,
        select: same,
        get: () => {
          const failure = failingCollections.get(name);
          if (failure !== undefined) return Promise.reject(failure);
          const docs = [...store.entries()]
            .filter(
              ([path, data]) =>
                path.startsWith(`${name}/`) &&
                filters.every(([field, value]) => data[field] === value)
            )
            .map(([path]) => snap(ref(path)));
          return Promise.resolve({ docs, size: docs.length });
        }
      };
    };
    const db = {
      collection: (name: string) => ({
        doc: (id: string) => {
          const target = ref(`${name}/${id}`);
          return { ...target, get: () => Promise.resolve(snap(target)) };
        },
        where: (field: string, op: string, value: unknown) =>
          query(name, []).where(field, op, value)
      }),
      getAll: (...targets: { id: string; path: string }[]) =>
        Promise.resolve(targets.map(snap)),
      runTransaction: (callback: (transaction: never) => unknown) =>
        Promise.resolve(
          callback({
            get: (target: { id: string; path: string }) =>
              Promise.resolve(snap(target)),
            update: (
              target: { path: string },
              fields: Record<string, unknown>
            ) =>
              store.set(target.path, { ...store.get(target.path), ...fields }),
            set: (
              target: { path: string },
              data: Record<string, unknown>,
              options?: { merge?: boolean }
            ) =>
              store.set(
                target.path,
                options?.merge === true
                  ? { ...store.get(target.path), ...data }
                  : { ...data }
              ),
            create: (target: { path: string }, data: Record<string, unknown>) =>
              store.set(target.path, { ...data })
          } as never)
        )
    } as unknown as Firestore;
    return { db, store, failingCollections };
  }

  function setup(jobs: Record<string, Record<string, unknown>> = {}) {
    const memory = memoryFirestore({
      'calendar_pilot_configuration/active': {
        activeSourceId: C1_SYNTHETIC_CALENDAR_SOURCE_ID,
        version: 0,
        expiresAt: '2099-01-01T00:00:00.000Z',
        inboundEnabled: true,
        outboundEnabled: true,
        workerLeaseOwner: null,
        workerLeaseExpiresAt: null,
        health: 'healthy'
      },
      ...Object.fromEntries(
        Object.entries(jobs).map(([id, job]) => [
          `calendar_pilot_outbox/${id}`,
          job
        ])
      )
    });
    const clock = { monotonic: 1_000 };
    const runtime = new CalendarPilotRuntime(
      memory.db,
      {
        CALENDAR_PILOT_RUNTIME_MODE: 'C1_SYNTHETIC_ADC',
        GOOGLE_CLOUD_PROJECT: 'beauessence-clinic-stg-c1a01',
        CALENDAR_PILOT_PSEUDONYM_KEY: 'p'.repeat(32),
        GOOGLE_CALENDAR_AUTH: 'CLOUD_ADC',
        GOOGLE_CALENDAR_ID: 'synthetic-calendar-id',
        CALENDAR_PILOT_WORKER_SERVICE_ACCOUNT_EMAIL: 'worker@synthetic.invalid'
      },
      () => NOW,
      syntheticOpenMaintenanceControl(),
      () => clock.monotonic
    );
    const token = () => Promise.resolve('synthetic-token');
    Object.assign(runtime, { readToken: token, writeToken: token });
    const configuration = () =>
      memory.store.get('calendar_pilot_configuration/active') ?? {};
    return { ...memory, runtime, configuration, clock };
  }

  /** The reconciler's own writer and uncertain-write hook, reached through one round. */
  function reconcilerWrites(
    drive: (reconciler: {
      readonly writer: GoogleCalendarEventWriter;
      readonly onUncertainWrite: (error: unknown) => void;
    }) => Promise<void>
  ) {
    vi.mocked(runCalendarPilotFullScanRound).mockImplementationOnce(
      async (port) => {
        const options = Reflect.get(port, 'options') as object;
        const reconciler = Reflect.get(options, 'reconciler') as object;
        await drive(
          Reflect.get(reconciler, 'options') as Parameters<typeof drive>[0]
        );
        throw new Error('The synthetic round must stop in drive().');
      }
    );
  }

  /** Same shape as the adapter's write step: report, then rethrow. */
  async function reconcilerWrite(
    reconciler: Parameters<Parameters<typeof reconcilerWrites>[0]>[0],
    event: CalendarWriteEvent
  ) {
    try {
      await reconciler.writer.upsert(event);
    } catch (error) {
      reconciler.onUncertainWrite(error);
      throw error;
    }
  }

  const syntheticWrite = (linkId: string): CalendarWriteEvent => ({
    eventId: calendarEventId(linkId),
    title: 'Synthetic event',
    startsAt: '2026-12-02T04:00:00.000Z',
    endsAt: '2026-12-02T04:30:00.000Z',
    linkId
  });

  /** Inbound sync whose only Calendar call is the reader's GET listEvents. */
  function inboundListEvents() {
    return vi
      .spyOn(CalendarSyncEngine.prototype, 'run')
      .mockImplementation(async function (this: CalendarSyncEngine) {
        const reader = Reflect.get(this, 'reader') as GoogleCalendarEventReader;
        await reader.listEvents({
          timeMin: '2026-12-01T00:00:00.000Z',
          timeMax: '2026-12-03T00:00:00.000Z'
        });
        return {} as Awaited<ReturnType<CalendarSyncEngine['run']>>;
      });
  }

  const deleteJob = {
    kind: 'calendar_projection_delete',
    status: 'pending',
    localRecordId: LINK,
    generation: 0,
    createdAt: '2026-12-02T00:00:00.000Z'
  };
  const syntheticEvent = () =>
    new Response(
      JSON.stringify({
        id: calendarEventId(LINK),
        etag: '"synthetic-etag"',
        extendedProperties: { private: { beauessenceLinkId: LINK } }
      })
    );

  describe('a restore staff asked for by keeping the clinic side', () => {
    const EVENT_ID = 'handmade0001';
    const appointment = (id: string) => ({
      appointmentId: id,
      patientCode: 'A17',
      bookingKind: 'initial',
      serviceId: 'service_snoring',
      startsAt: '2026-12-02T04:00:00.000Z',
      endsAt: '2026-12-02T04:30:00.000Z',
      status: 'confirmed',
      version: 1
    });

    async function restore(
      stored: Record<string, unknown>,
      reviewed = '"reviewed"',
      mirrored = reviewed
    ) {
      const { runtime, store } = setup({
        job_1: {
          kind: 'calendar_projection_restore',
          status: 'pending',
          mirrorId: 'mirror_1',
          expectedEtag: reviewed,
          generation: 0,
          createdAt: '2026-12-02T00:00:00.000Z'
        }
      });
      store.set('calendar_pilot_mirrors/mirror_1', {
        sourceId: C1_SYNTHETIC_CALENDAR_SOURCE_ID,
        externalEventId: EVENT_ID,
        etag: mirrored,
        linkId: LINK,
        // Moved in Google before it was deleted; nobody adopted that time.
        parsed: {
          ok: true,
          kind: 'appointment',
          patientCode: 'A17',
          bookingKind: 'initial',
          serviceId: 'service_snoring',
          displayLabel: 'A17，初診，止鼾',
          startsAt: '2026-12-02T07:00:00.000Z',
          endsAt: '2026-12-02T07:30:00.000Z'
        }
      });
      store.set(`calendar_pilot_appointments/${LINK}`, appointment(LINK));
      for (const [path, id] of [
        ['calendar_pilot_appointments', 'other_booking'],
        ['calendar_pilot_projections', 'other_busy'],
        ['appointments', 'other_clinic_booking']
      ] as const)
        store.set(`${path}/${id}`, appointment(id));
      inboundListEvents();
      const patches: { ifMatch: string | null; body: unknown }[] = [];
      vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
        // The event is known, so nothing may ask Google for a new one.
        if (init?.method === 'POST')
          return Promise.resolve(new Response(null, { status: 400 }));
        if (init?.method === 'PATCH') {
          patches.push({
            ifMatch: new Headers(init.headers).get('If-Match'),
            body: JSON.parse(init.body as string) as unknown
          });
          return Promise.resolve(Response.json({ status: 'confirmed' }));
        }
        return Promise.resolve(
          Response.json(
            (url as string).endsWith(`/events/${EVENT_ID}`)
              ? {
                  id: EVENT_ID,
                  etag: '"reviewed"',
                  status: 'cancelled',
                  ...stored
                }
              : { items: [] }
          )
        );
      });
      const summary = await runtime.run();
      return {
        summary,
        patches,
        job: store.get('calendar_pilot_outbox/job_1')
      };
    }
    const marked = (linkId: unknown) => ({
      extendedProperties: { private: { beauessenceLinkId: linkId } }
    });

    it.each([
      ['no marker', {}],
      ['an empty marker', marked('')],
      ['the marker of a record that is gone', marked('released_busy')],
      ['its own marker', marked(LINK)]
    ])('writes the booking to an event with %s', async (_, stored) => {
      const { patches, job } = await restore(stored);
      expect(patches).toEqual([
        {
          ifMatch: '"reviewed"',
          body: expect.objectContaining({
            status: 'confirmed',
            start: expect.objectContaining({
              dateTime: '2026-12-02T04:00:00.000Z'
            }) as unknown,
            ...marked(LINK)
          }) as unknown
        }
      ]);
      expect(job).toMatchObject({ status: 'completed' });
    });

    it.each(['other_booking', 'other_busy', 'other_clinic_booking'])(
      'never writes to an event marked as %s, which is still kept',
      async (linkId) => {
        const { summary, patches, job } = await restore(marked(linkId));
        expect(patches).toEqual([]);
        expect(summary).toMatchObject({ failedJobs: 1 });
        // Nothing was sent, so its outcome is known.
        expect(job).toMatchObject({ status: 'dead_letter' });
      }
    );

    it.each([
      ['no marker', 'confirmed', {}],
      ['its own marker', 'confirmed', marked(LINK)],
      ['no marker', 'cancelled', {}],
      ['its own marker', 'cancelled', marked(LINK)]
    ])(
      'leaves an event with %s alone that became %s after the review',
      async (_, status, stored) => {
        const { patches, job } = await restore({
          ...stored,
          etag: '"now"',
          status
        });
        expect(patches).toEqual([]);
        expect(job).toMatchObject({ status: 'superseded' });
      }
    );

    const first = deletionEtag(EVENT_ID);
    const later = deletionEtag(EVENT_ID, '"before"');
    it.each([
      ['writes while it is still deleted', 'cancelled', later, later, true],
      ['writes for a job of the older form', 'cancelled', first, first, true],
      ['leaves it alone once it is back', 'confirmed', later, later, false],
      ['leaves a later deletion alone', 'cancelled', first, later, false]
    ])(
      '%s when the deletion was listed without a version',
      async (_, status, reviewed, mirrored, written) => {
        const { patches, job } = await restore(
          { etag: '"now"', status },
          reviewed,
          mirrored
        );
        expect(patches).toMatchObject(written ? [{ ifMatch: '"now"' }] : []);
        expect(job).toMatchObject({
          status: written ? 'completed' : 'superseded'
        });
      }
    );

    it('writes to a live event that is still the reviewed version', async () => {
      const { patches, job } = await restore({
        etag: '"reviewed"',
        status: 'confirmed'
      });
      expect(patches).toMatchObject([{ ifMatch: '"reviewed"' }]);
      expect(job).toMatchObject({ status: 'completed' });
    });
  });

  it('releases the lease after an inbound GET timeout so the next run acquires', async () => {
    const { runtime, configuration } = setup();
    inboundListEvents();
    const transport = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(
        new DOMException('Synthetic timeout.', 'TimeoutError')
      );

    await expect(runtime.run()).rejects.toThrow();
    expect(configuration()).toMatchObject({
      workerLeaseOwner: null,
      workerLeaseExpiresAt: null,
      health: 'degraded'
    });

    transport.mockResolvedValueOnce(
      new Response(JSON.stringify({ items: [] }))
    );
    await expect(runtime.run()).resolves.toMatchObject({ acquired: true });
  });

  it('releases the lease after a retryable GET failure inside an outbound job', async () => {
    const { runtime, configuration, store } = setup({ job_1: deleteJob });
    inboundListEvents();
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('{}', { status: 503 })
    );

    await expect(runtime.run()).rejects.toThrow(/lease/iu);
    expect(store.get('calendar_pilot_outbox/job_1')).toMatchObject({
      status: 'failed',
      lastErrorCode: 'needs_reconcile'
    });
    expect(configuration()).toMatchObject({
      workerLeaseOwner: null,
      health: 'degraded',
      lastErrorCode: 'calendar_api_error'
    });
  });

  const usageLimit = (status: number, reason = 'rateLimitExceeded') =>
    Response.json(
      {
        error: {
          code: status,
          errors: [{ domain: 'usageLimits', reason, message: 'Synthetic' }]
        }
      },
      { status }
    );

  it.each([
    { name: '403 rateLimitExceeded', reply: () => usageLimit(403) },
    {
      name: '403 userRateLimitExceeded',
      reply: () => usageLimit(403, 'userRateLimitExceeded')
    },
    {
      name: '403 quotaExceeded',
      reply: () => usageLimit(403, 'quotaExceeded')
    },
    { name: '429', reply: () => usageLimit(429) }
  ])(
    'backs off a job whose read met a usage limit: $name',
    async ({ reply }) => {
      const { runtime, configuration, store } = setup({ job_1: deleteJob });
      inboundListEvents();
      const transport = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(reply())
        .mockImplementation(() =>
          Promise.resolve(Response.json({ items: [] }))
        );

      await expect(runtime.run()).resolves.toMatchObject({ failedJobs: 1 });
      expect(transport.mock.calls[0]?.[1]).toMatchObject({ method: 'GET' });
      expect(store.get('calendar_pilot_outbox/job_1')).toMatchObject({
        status: 'pending',
        attemptCount: 1,
        lastErrorCode: 'calendar_api_error',
        leaseOwner: null
      });
      expect(configuration()['workerLeaseOwner']).toBeNull();
    }
  );

  it.each([
    {
      name: '429 on a read',
      replies: () => [usageLimit(429)],
      first: { status: 'pending', attemptCount: 1 }
    },
    {
      name: '403 on a read',
      replies: () => [usageLimit(403)],
      first: { status: 'pending', attemptCount: 1 }
    },
    {
      name: '403 on a write',
      replies: () => [syntheticEvent(), usageLimit(403)],
      first: { status: 'failed', lastErrorCode: 'needs_reconcile' }
    }
  ])(
    'ends the run at a usage limit and gives the other jobs back: $name',
    async ({ replies, first }) => {
      const { runtime, configuration, store } = setup({
        job_1: deleteJob,
        job_2: { ...deleteJob, createdAt: '2026-12-02T00:00:01.000Z' },
        job_3: {
          ...deleteJob,
          createdAt: '2026-12-02T00:00:02.000Z',
          attemptCount: 2,
          nextAttemptAt: '2026-12-02T00:00:03.000Z'
        }
      });
      const sync = inboundListEvents();
      const transport = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(() =>
          Promise.resolve(Response.json({ items: [] }))
        );
      const answers = replies();
      for (const reply of answers) transport.mockResolvedValueOnce(reply);

      await expect(runtime.run()).resolves.toEqual({
        acquired: true,
        processedJobs: 0,
        failedJobs: 1,
        usageLimited: true
      });
      expect(transport).toHaveBeenCalledTimes(answers.length);
      expect(sync).not.toHaveBeenCalled();
      expect(store.get('calendar_pilot_outbox/job_1')).toMatchObject(first);
      const untouched = store.get('calendar_pilot_outbox/job_2');
      expect(untouched).toMatchObject({
        status: 'pending',
        leaseOwner: null,
        leaseExpiresAt: null
      });
      expect(untouched).not.toHaveProperty('attemptCount');
      expect(untouched).not.toHaveProperty('lastErrorCode');
      expect(store.get('calendar_pilot_outbox/job_3')).toMatchObject({
        status: 'pending',
        leaseOwner: null,
        leaseExpiresAt: null,
        attemptCount: 2,
        nextAttemptAt: '2026-12-02T00:00:03.000Z'
      });
      // The skipped sync shows, as it does when Google limits the sync itself.
      expect(configuration()).toMatchObject({
        workerLeaseOwner: null,
        health: 'degraded',
        lastErrorCode: 'calendar_api_error'
      });
    }
  );

  it('sends Google one request when a scheduled run meets a usage limit', async () => {
    const { runtime, configuration } = setup({
      job_1: deleteJob,
      job_2: { ...deleteJob, createdAt: '2026-12-02T00:00:01.000Z' }
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const realFetch = globalThis.fetch;
    let googleRequests = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith('http://127.0.0.1:')) return realFetch(input, init);
      googleRequests += 1;
      return Promise.resolve(usageLimit(429));
    });
    const reconcile = vi.fn(async () => {
      await runtime.runReconciliationRound();
    });
    // Wired as startCalendarPilotWorker does.
    const server = createCalendarPilotServer({
      run: () => runtime.run(),
      reconcile,
      inspect: () => Promise.reject(new Error('Not used here.'))
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const { port } = server.address() as AddressInfo;
      const response = await fetch(
        `http://127.0.0.1:${port}/tasks/calendar-sync`,
        { method: 'POST' }
      );
      expect({
        googleRequests,
        reconcileRounds: reconcile.mock.calls.length
      }).toEqual({ googleRequests: 1, reconcileRounds: 0 });
      expect(response.status).toBe(200);
      // The public response keeps its shape.
      await expect(response.json()).resolves.toEqual({
        acquired: true,
        processedJobs: 0,
        failedJobs: 1
      });
    } finally {
      server.close();
      await once(server, 'close');
    }
    expect(configuration()).toMatchObject({
      health: 'degraded',
      lastErrorCode: 'calendar_api_error'
    });
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
      event: 'calendar_sync_completed',
      severity: 'WARNING',
      reconciled: false,
      errorCode: 'calendar_usage_limited'
    });
  });

  it('does not retry a usage limit that answered a write', async () => {
    const { runtime, configuration, store } = setup({ job_1: deleteJob });
    inboundListEvents();
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(syntheticEvent())
      .mockResolvedValueOnce(usageLimit(403))
      .mockImplementation(() => Promise.resolve(Response.json({ items: [] })));

    await expect(runtime.run()).resolves.toMatchObject({ failedJobs: 1 });
    expect(store.get('calendar_pilot_outbox/job_1')).toMatchObject({
      status: 'failed',
      lastErrorCode: 'needs_reconcile'
    });
    expect(configuration()['workerLeaseOwner']).toBeNull();
  });

  it.each([
    {
      name: 'transport rejection',
      reply: () => Promise.reject(new TypeError('Synthetic reset.')),
      code: 'worker_error'
    },
    {
      name: 'retryable status',
      reply: () => Promise.resolve(new Response('{}', { status: 503 })),
      code: 'calendar_api_error'
    }
  ])(
    'keeps the owner after a write with an unknown outcome: $name',
    async ({
      reply,
      code
    }: {
      reply: () => Promise<Response>;
      code: string;
    }) => {
      const { runtime, configuration, store } = setup({ job_1: deleteJob });
      const transport = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(syntheticEvent())
        .mockImplementationOnce(reply);

      await expect(runtime.run()).rejects.toThrow(/lease/iu);
      expect(transport.mock.calls[1]?.[1]).toMatchObject({ method: 'DELETE' });
      expect(store.get('calendar_pilot_outbox/job_1')).toMatchObject({
        status: 'failed',
        lastErrorCode: 'needs_reconcile'
      });
      const owner = configuration()['workerLeaseOwner'];
      expect(owner).toEqual(expect.any(String));
      expect(configuration()['health']).toBe('degraded');
      expect(configuration()['lastErrorCode']).toBe(code);

      // The stuck owner still refuses the next run.
      await expect(runtime.run()).resolves.toMatchObject({ acquired: false });
      expect(configuration()['workerLeaseOwner']).toBe(owner);
      expect(transport).toHaveBeenCalledTimes(2);
    }
  );

  it('marks health degraded when claiming jobs fails before the sync stage', async () => {
    const { runtime, configuration, failingCollections } = setup();
    failingCollections.set(
      'calendar_pilot_outbox',
      new Error('Synthetic query failure.')
    );

    await expect(runtime.run()).rejects.toThrow(/Synthetic query failure/u);
    expect(configuration()).toMatchObject({
      workerLeaseOwner: null,
      health: 'degraded',
      lastErrorCode: 'worker_error'
    });
  });

  it('marks health degraded when loading the sync configuration fails', async () => {
    const { runtime, configuration } = setup();
    vi.spyOn(
      FirestoreCalendarSyncRepository.prototype,
      'loadConfiguration'
    ).mockRejectedValueOnce(new Error('Synthetic configuration failure.'));

    await expect(runtime.run()).rejects.toThrow(/Synthetic configuration/u);
    expect(configuration()).toMatchObject({
      workerLeaseOwner: null,
      health: 'degraded'
    });
  });

  it('puts health back when an activation in progress skips inbound sync', async () => {
    const { runtime, configuration } = setup({
      activation_1: {
        kind: 'calendar_source_activated',
        status: 'processing',
        generation: 0,
        leaseOwner: 'synthetic_other_worker',
        leaseExpiresAt: '2099-01-01T00:00:00.000Z',
        createdAt: '2026-12-02T00:00:00.000Z'
      }
    });
    const sync = inboundListEvents();

    await expect(runtime.run()).resolves.toEqual({
      acquired: true,
      processedJobs: 0,
      failedJobs: 0
    });
    expect(sync).not.toHaveBeenCalled();
    expect(configuration()).toMatchObject({
      workerLeaseOwner: null,
      health: 'healthy'
    });
  });
  it('marks health degraded when a reconciliation read fails', async () => {
    const { runtime, configuration } = setup();
    const transport = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new TypeError('Synthetic reset.'));

    await expect(runtime.runReconciliationRound()).rejects.toThrow();
    expect(transport.mock.calls[0]?.[1]).toMatchObject({ method: 'GET' });
    expect(configuration()).toMatchObject({
      workerLeaseOwner: null,
      health: 'degraded',
      lastErrorCode: 'calendar_api_error'
    });
  });

  it('keeps the reconciliation owner and marks health degraded after an unknown write outcome', async () => {
    const { runtime, configuration } = setup();
    const transport = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new TypeError('Synthetic reset.'));
    reconcilerWrites((reconciler) =>
      reconcilerWrite(reconciler, syntheticWrite('synthetic_appt_1'))
    );

    await expect(runtime.runReconciliationRound()).rejects.toThrow(/lease/iu);
    expect(transport.mock.calls[0]?.[1]).toMatchObject({ method: 'POST' });
    expect(configuration()['workerLeaseOwner']).toEqual(expect.any(String));
    expect(configuration()['health']).toBe('degraded');
    await expect(runtime.runReconciliationRound()).resolves.toMatchObject({
      acquired: false,
      blocked: 'owner_present'
    });
  });

  it.each([400, 403, 404])(
    'releases the reconciliation owner when Google refuses the write (%i)',
    async (status) => {
      const { runtime, configuration } = setup();
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response('{}', { status })
      );
      reconcilerWrites((reconciler) =>
        reconcilerWrite(reconciler, syntheticWrite('synthetic_appt_1'))
      );

      await expect(runtime.runReconciliationRound()).rejects.toThrow();
      expect(configuration()).toMatchObject({
        workerLeaseOwner: null,
        health: 'degraded',
        lastErrorCode: 'calendar_api_error'
      });
    }
  );

  it.each([
    { name: '503', reply: () => new Response('{}', { status: 503 }) },
    {
      name: 'accepted without a confirmed status',
      reply: () => Response.json({ status: 'tentative' })
    }
  ])(
    'keeps the reconciliation owner when the write may have applied: $name',
    async ({ reply }) => {
      const { runtime, configuration } = setup();
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(reply());
      reconcilerWrites((reconciler) =>
        reconcilerWrite(reconciler, syntheticWrite('synthetic_appt_1'))
      );

      await expect(runtime.runReconciliationRound()).rejects.toThrow();
      expect(configuration()['workerLeaseOwner']).toEqual(expect.any(String));
    }
  );

  describe('a preflight that cannot pass', () => {
    const PREFLIGHT = 'calendar_pilot_preflights/preflight_1';
    const JOB = 'calendar_pilot_outbox/preflight_1';
    const preflightJob = {
      kind: 'calendar_source_preflight',
      status: 'pending',
      sourceId: C1_SYNTHETIC_CALENDAR_SOURCE_ID,
      createdAt: '2026-12-02T00:00:00.000Z',
      attemptCount: 0
    };
    const prepare = () => {
      const memory = setup({ preflight_1: preflightJob });
      memory.store.set(PREFLIGHT, {
        preflightId: 'preflight_1',
        status: 'queued'
      });
      inboundListEvents();
      return memory;
    };
    const page = () => Response.json({ items: [] });

    it('ends as failed when the calendar cannot be read', async () => {
      const { runtime, store } = prepare();
      vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response('{}', { status: 403 }))
        .mockImplementation(() => Promise.resolve(page()));
      await expect(runtime.run()).resolves.toMatchObject({ failedJobs: 1 });
      expect(store.get(JOB)).toMatchObject({ status: 'dead_letter' });
      expect(store.get(PREFLIGHT)).toEqual({
        preflightId: 'preflight_1',
        status: 'failed',
        completedAt: NOW
      });
    });

    it('ends as failed when the write probe is refused, and the job still needs reconciling', async () => {
      const { runtime, store } = prepare();
      vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) =>
        Promise.resolve(
          init?.method === 'GET' ? page() : new Response('{}', { status: 403 })
        )
      );
      await expect(runtime.run()).resolves.toMatchObject({ failedJobs: 1 });
      expect(store.get(JOB)).toMatchObject({
        status: 'failed',
        lastErrorCode: 'needs_reconcile'
      });
      expect(store.get(PREFLIGHT)).toMatchObject({ status: 'failed' });
    });

    it('ends as failed when the outcome of the write probe is unknown', async () => {
      const { runtime, store } = prepare();
      vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) =>
        Promise.resolve(
          init?.method === 'GET' ? page() : new Response('{}', { status: 503 })
        )
      );
      await expect(runtime.run()).rejects.toThrow(/lease/iu);
      expect(store.get(JOB)).toMatchObject({
        status: 'failed',
        lastErrorCode: 'needs_reconcile'
      });
      expect(store.get(PREFLIGHT)).toMatchObject({ status: 'failed' });
    });

    it('stays queued while the job will be retried', async () => {
      const { runtime, store } = prepare();
      Object.assign(runtime, {
        readToken: () =>
          Promise.reject(new CalendarError('Synthetic token failure.', true))
      });
      await expect(runtime.run()).rejects.toThrow();
      expect(store.get(JOB)).toMatchObject({ status: 'pending' });
      expect(store.get(PREFLIGHT)).toMatchObject({ status: 'queued' });
    });
  });

  it('releases the reconciliation owner when a write after a successful one never dispatches', async () => {
    const { runtime, configuration, clock } = setup();
    const transport = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({}));
    reconcilerWrites(async (reconciler) => {
      await reconcilerWrite(reconciler, syntheticWrite('synthetic_appt_1'));
      // The reconciliation deadline passes before the next write is sent.
      clock.monotonic += 15_000;
      await reconcilerWrite(reconciler, syntheticWrite('synthetic_appt_2'));
    });

    await expect(runtime.runReconciliationRound()).rejects.toThrow(
      CalendarPilotLeaseLostError
    );
    expect(transport).toHaveBeenCalledOnce();
    expect(configuration()).toMatchObject({
      workerLeaseOwner: null,
      health: 'degraded'
    });
  });
});

describe('calendar pilot worker lease automatic unlock (D2)', () => {
  const CONFIG = 'calendar_pilot_configuration/active';
  const MARKER = 'calendar_pilot_lease_recovery/active';
  const AUDITS = 'calendar_pilot_audit_events/';
  const STARTED = '2026-12-02T01:00:00.000Z';
  const at = (minutes: number) =>
    new Date(Date.parse(STARTED) + minutes * 60_000).toISOString();

  interface Write {
    readonly op: 'update' | 'set' | 'create';
    readonly path: string;
    readonly data: Record<string, unknown>;
  }

  /**
   * Synthetic Firestore whose transaction writes commit together, and whose
   * snapshots carry `readTime` (the server clock) from `server.now`.
   */
  function leaseStore(lease: Record<string, unknown> = {}) {
    const configuration: Record<string, unknown> = {
      activeSourceId: C1_SYNTHETIC_CALENDAR_SOURCE_ID,
      version: 0,
      expiresAt: '2099-01-01T00:00:00.000Z',
      inboundEnabled: true,
      outboundEnabled: true,
      health: 'syncing',
      workerLeaseOwner: 'synthetic_stuck_owner',
      workerLeaseExpiresAt: at(4),
      workerLeaseAcquiredAt: STARTED,
      ...lease
    };
    for (const [field, value] of Object.entries(configuration))
      if (value === undefined) delete configuration[field];
    const store = new Map<string, Record<string, unknown>>([
      [CONFIG, configuration]
    ]);
    const server: { now: string | undefined } = { now: at(19) };
    const commits: Write[][] = [];
    const db = {
      collection: (name: string) => ({
        doc: (id: string) => ({ id, path: `${name}/${id}` })
      }),
      runTransaction: async (callback: (transaction: never) => unknown) => {
        const writes: Write[] = [];
        const write =
          (op: Write['op']) =>
          (target: { path: string }, data: Record<string, unknown>) => {
            writes.push({ op, path: target.path, data });
          };
        const result = await callback({
          get: (target: { path: string }) => {
            const data = store.get(target.path);
            return Promise.resolve({
              exists: data !== undefined,
              data: () => (data === undefined ? undefined : { ...data }),
              readTime:
                server.now === undefined
                  ? undefined
                  : Timestamp.fromMillis(Date.parse(server.now))
            });
          },
          update: write('update'),
          set: write('set'),
          create: write('create')
        } as never);
        if (writes.some(({ op, path }) => op === 'create' && store.has(path)))
          throw new Error('Synthetic ALREADY_EXISTS.');
        for (const { op, path, data } of writes)
          store.set(
            path,
            op === 'update' ? { ...store.get(path), ...data } : { ...data }
          );
        if (writes.length > 0) commits.push(writes);
        return result;
      }
    } as unknown as Firestore;
    // A new instance per call: nothing survives in process memory.
    const worker = () =>
      new CalendarPilotRuntime(db, {
        CALENDAR_PILOT_RUNTIME_MODE: 'C1_SYNTHETIC_ADC',
        GOOGLE_CLOUD_PROJECT: 'beauessence-clinic-stg-c1a01',
        CALENDAR_PILOT_PSEUDONYM_KEY: 'p'.repeat(32),
        GOOGLE_CALENDAR_AUTH: 'CLOUD_ADC',
        GOOGLE_CALENDAR_ID: 'synthetic-calendar-id'
      });
    const acquire = (localNow = at(0)) =>
      worker()['acquire']('synthetic_next_owner', localNow);
    const audits = () =>
      [...store.keys()].filter((path) => path.startsWith(AUDITS));
    return { store, server, commits, worker, acquire, audits };
  }

  it('keeps a stuck owner until the lease plus the 15-minute GRACE has passed', async () => {
    const lease = leaseStore();
    lease.server.now = new Date(Date.parse(at(19)) - 1).toISOString();
    await expect(lease.acquire()).resolves.toBeUndefined();
    expect(lease.store.get(CONFIG)).toMatchObject({
      workerLeaseOwner: 'synthetic_stuck_owner',
      health: 'syncing'
    });
    expect(lease.commits).toEqual([]);
  });

  it('unlocks after the lease plus GRACE, and the next acquire takes over', async () => {
    const lease = leaseStore();
    await expect(lease.acquire()).resolves.toBeUndefined();
    expect(lease.store.get(CONFIG)).toMatchObject({
      workerLeaseOwner: null,
      workerLeaseExpiresAt: null,
      workerLeaseAcquiredAt: null,
      health: 'degraded',
      lastErrorCode: 'worker_lease_auto_unlocked'
    });
    expect(lease.store.get(MARKER)).toEqual({ lastAutoUnlockAt: at(19) });

    await expect(lease.acquire()).resolves.toBe(0);
    expect(lease.store.get(CONFIG)).toMatchObject({
      workerLeaseOwner: 'synthetic_next_owner',
      workerLeaseAcquiredAt: at(19),
      health: 'syncing'
    });
  });

  it('writes degraded health, the marker and one created audit record in one transaction', async () => {
    const lease = leaseStore();
    await lease.acquire();
    expect(lease.commits).toHaveLength(1);
    const [writes] = lease.commits;
    expect(writes).toHaveLength(3);
    expect(writes).toEqual(
      expect.arrayContaining([
        {
          op: 'update',
          path: CONFIG,
          data: {
            workerLeaseOwner: null,
            workerLeaseExpiresAt: null,
            workerLeaseAcquiredAt: null,
            health: 'degraded',
            lastErrorCode: 'worker_lease_auto_unlocked'
          }
        },
        { op: 'set', path: MARKER, data: { lastAutoUnlockAt: at(19) } },
        {
          op: 'create',
          path: expect.stringMatching(
            /^calendar_pilot_audit_events\/worker_lease_auto_unlock_[0-9a-f]{64}$/u
          ),
          data: {
            action: 'calendar_worker_lease_auto_unlocked',
            actorId: 'calendar_sync_worker',
            previousOwner: 'synthetic_stuck_owner',
            previousErrorCode: null,
            leaseAcquiredAt: STARTED,
            leaseExpiresAt: at(4),
            occurredAt: at(19)
          }
        }
      ])
    );
  });

  it('keeps the error code that held the owner in the audit record', async () => {
    const lease = leaseStore({ lastErrorCode: 'calendar_api_error' });
    await lease.acquire();
    const [auditPath] = lease.audits();
    expect(lease.store.get(auditPath as string)).toMatchObject({
      previousErrorCode: 'calendar_api_error'
    });
    expect(lease.store.get(CONFIG)).toMatchObject({
      lastErrorCode: 'worker_lease_auto_unlocked'
    });
  });

  it('creates the audit record and writes nothing if it already exists', async () => {
    const first = leaseStore();
    await first.acquire();
    const [auditPath] = first.audits();
    expect(auditPath).toBeDefined();

    const second = leaseStore();
    second.store.set(auditPath as string, { action: 'synthetic_existing' });
    await expect(second.acquire()).rejects.toThrow(/ALREADY_EXISTS/u);
    expect(second.store.get(CONFIG)).toMatchObject({
      workerLeaseOwner: 'synthetic_stuck_owner',
      health: 'syncing'
    });
    expect(second.store.has(MARKER)).toBe(false);
    expect(second.store.get(auditPath as string)).toEqual({
      action: 'synthetic_existing'
    });
  });

  it('judges the GRACE by Firestore read time, not the worker clock', async () => {
    // The worker clock is long past GRACE; the server is still inside it.
    const inside = leaseStore();
    inside.server.now = at(10);
    await expect(inside.acquire(at(600))).resolves.toBeUndefined();
    expect(inside.store.get(CONFIG)).toMatchObject({
      workerLeaseOwner: 'synthetic_stuck_owner'
    });
    expect(inside.commits).toEqual([]);

    // The worker clock is still inside the lease; the server is past GRACE.
    const past = leaseStore();
    past.server.now = at(20);
    await past.acquire(at(1));
    expect(past.store.get(CONFIG)).toMatchObject({ workerLeaseOwner: null });
  });

  it('records the lease start from Firestore read time and clears it on release', async () => {
    const lease = leaseStore({
      workerLeaseOwner: null,
      workerLeaseExpiresAt: null,
      workerLeaseAcquiredAt: null
    });
    lease.server.now = at(7);
    const runtime = lease.worker();
    await expect(
      runtime['acquire']('synthetic_next_owner', at(0))
    ).resolves.toBe(0);
    expect(lease.store.get(CONFIG)).toMatchObject({
      workerLeaseOwner: 'synthetic_next_owner',
      workerLeaseExpiresAt: at(4),
      workerLeaseAcquiredAt: at(7)
    });
    await runtime['release']('synthetic_next_owner', true);
    expect(lease.store.get(CONFIG)).toMatchObject({
      workerLeaseOwner: null,
      workerLeaseExpiresAt: null,
      workerLeaseAcquiredAt: null
    });
  });

  it.each([
    { workerLeaseAcquiredAt: null },
    { workerLeaseAcquiredAt: undefined },
    { workerLeaseAcquiredAt: 'not-a-time' },
    { workerLeaseAcquiredAt: '2026-02-30T00:00:00Z' },
    { workerLeaseAcquiredAt: '2026-12-02T09:00:00+08:00' },
    { workerLeaseAcquiredAt: Date.parse(STARTED) },
    { workerLeaseExpiresAt: null },
    { workerLeaseExpiresAt: undefined },
    { workerLeaseExpiresAt: 'not-a-time' },
    { workerLeaseOwner: null },
    { workerLeaseOwner: '' }
  ])(
    'never unlocks when a lease field is null, missing or malformed: %j',
    async (field) => {
      const lease = leaseStore(field);
      lease.server.now = at(24 * 60);
      await expect(lease.acquire()).resolves.toBeUndefined();
      expect(lease.commits).toEqual([]);
      expect(lease.audits()).toEqual([]);
    }
  );

  it('never unlocks without a Firestore read time', async () => {
    const lease = leaseStore();
    lease.server.now = undefined;
    await expect(lease.acquire(at(600))).resolves.toBeUndefined();
    expect(lease.commits).toEqual([]);
  });

  it('allows one automatic unlock in 24 hours, then alerts and leaves the owner', async () => {
    const lease = leaseStore();
    await lease.acquire();
    const second = {
      workerLeaseOwner: 'synthetic_second_stuck_owner',
      workerLeaseAcquiredAt: at(30),
      workerLeaseExpiresAt: at(34)
    };
    Object.assign(lease.store.get(CONFIG) ?? {}, second, { health: 'syncing' });

    lease.server.now = at(19 + 24 * 60 - 1);
    await expect(lease.acquire()).resolves.toBeUndefined();
    expect(lease.store.get(CONFIG)).toMatchObject({
      ...second,
      health: 'degraded',
      lastErrorCode: 'worker_lease_auto_unlock_limited'
    });
    expect(lease.store.get(MARKER)).toEqual({ lastAutoUnlockAt: at(19) });
    expect(lease.audits()).toHaveLength(1);

    // The alert is written once, not on every scheduled attempt.
    const commits = lease.commits.length;
    await expect(lease.acquire()).resolves.toBeUndefined();
    expect(lease.commits).toHaveLength(commits);

    lease.server.now = at(19 + 24 * 60);
    await expect(lease.acquire()).resolves.toBeUndefined();
    expect(lease.store.get(CONFIG)).toMatchObject({
      workerLeaseOwner: null,
      lastErrorCode: 'worker_lease_auto_unlocked'
    });
    expect(lease.audits()).toHaveLength(2);
  });

  it('keeps the unlock marker in Firestore across a worker restart', async () => {
    const lease = leaseStore();
    await lease.worker()['acquire']('synthetic_next_owner', at(0));
    expect(lease.store.get(MARKER)).toEqual({ lastAutoUnlockAt: at(19) });
    Object.assign(lease.store.get(CONFIG) ?? {}, {
      workerLeaseOwner: 'synthetic_second_stuck_owner',
      workerLeaseAcquiredAt: at(30),
      workerLeaseExpiresAt: at(34)
    });
    lease.server.now = at(60);
    // A fresh runtime has no memory of the first unlock; only the marker does.
    await lease.worker()['acquire']('synthetic_after_restart', at(0));
    expect(lease.store.get(CONFIG)).toMatchObject({
      workerLeaseOwner: 'synthetic_second_stuck_owner',
      lastErrorCode: 'worker_lease_auto_unlock_limited'
    });
    expect(lease.audits()).toHaveLength(1);
  });

  it.each([null, 'not-a-time', 12])(
    'treats an unreadable unlock marker %j as the limit reached',
    async (lastAutoUnlockAt) => {
      const lease = leaseStore();
      lease.store.set(MARKER, { lastAutoUnlockAt });
      await expect(lease.acquire()).resolves.toBeUndefined();
      expect(lease.store.get(CONFIG)).toMatchObject({
        workerLeaseOwner: 'synthetic_stuck_owner',
        lastErrorCode: 'worker_lease_auto_unlock_limited'
      });
      expect(lease.audits()).toEqual([]);
    }
  );
});

describe('classifyCalendarPilotJobFailure (H1-2)', () => {
  const unavailable = Object.assign(new Error('Synthetic unavailable.'), {
    code: 14
  });

  it.each([
    ['a validation error', new Error('Synthetic appointment is missing.')],
    [
      'a non-retryable Calendar reply',
      new GoogleCalendarSyncError('x', 403, false)
    ],
    ['a non-retryable token failure', new CalendarError('x', false)],
    ['a non-Error value', 'synthetic']
  ])('treats %s before any Calendar write as permanent', (_name, error) => {
    expect(classifyCalendarPilotJobFailure(error, false)).toBe('permanent');
  });

  it.each([
    ['a retryable token exchange failure', new CalendarError('x', true)],
    ['a Firestore UNAVAILABLE error', unavailable]
  ])('treats %s before any Calendar write as transient', (_name, error) => {
    expect(classifyCalendarPilotJobFailure(error, false)).toBe('transient');
  });

  it('does not read a gRPC-like code off a Calendar error as transient', () => {
    expect(
      classifyCalendarPilotJobFailure(
        Object.assign(new GoogleCalendarSyncError('x', 400, false), {
          code: 14
        }),
        false
      )
    ).toBe('permanent');
  });

  it.each([
    new Error('Synthetic appointment is missing.'),
    new CalendarError('x', true),
    unavailable,
    new GoogleCalendarSyncError('x', 200, false)
  ])('never retries once a Calendar write was dispatched: %s', (error) => {
    expect(classifyCalendarPilotJobFailure(error, true)).toBe(
      'outcome_unknown'
    );
  });
});
