import { hasCalendarPilotWorkerLease as runtimeHasLease } from '@beauessence/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  C1_CALENDAR_SYNC_MAX_EXPIRES_AT,
  C1_CALENDAR_SYNC_SOURCE_ID,
  hasCalendarPilotWorkerLease,
  planC1CalendarSyncBootstrap,
  renewC1CalendarSync
} from './c1-calendar-sync-bootstrap.mjs';

const NOW = new Date('2026-09-20T12:00:00.000Z');

function environment(overrides = {}) {
  return {
    GOOGLE_CLOUD_PROJECT: 'beauessence-clinic-stg-c1a01',
    C1_CALENDAR_SYNC_BOOTSTRAP_CONFIRM: 'YES',
    C1_CALENDAR_SYNC_AUTHORITY_SHA: 'a'.repeat(40),
    C1_CALENDAR_SYNC_EXPIRES_AT: '2026-10-20T12:00:00.000Z',
    ...overrides
  };
}

describe('C1 Calendar sync bootstrap gate', () => {
  it.each([
    '2026-02-30T12:00:00Z',
    '2026-02-28T24:00:00Z',
    '2026-02-29T12:00:00Z'
  ])('rejects a normalized rather than real UTC expiry %s', (expiresAt) => {
    expect(() =>
      planC1CalendarSyncBootstrap(
        environment({ C1_CALENDAR_SYNC_EXPIRES_AT: expiresAt }),
        new Date('2026-02-20T12:00:00Z')
      )
    ).toThrow('C1_CALENDAR_SYNC_EXPIRES_AT must be an exact UTC timestamp.');
  });

  it('retains a real leap day and approved fractional UTC precision', () => {
    const expiresAt = '2028-02-29T12:00:00.123456Z';
    expect(
      planC1CalendarSyncBootstrap(
        environment({ C1_CALENDAR_SYNC_EXPIRES_AT: expiresAt }),
        new Date('2028-02-20T12:00:00Z')
      ).configuration.expiresAt
    ).toBe(expiresAt);
  });

  it('plans one bounded synthetic source without credentials', () => {
    const plan = planC1CalendarSyncBootstrap(environment(), NOW);
    expect(plan.configuration).toMatchObject({
      activeSourceId: C1_CALENDAR_SYNC_SOURCE_ID,
      inboundEnabled: true,
      outboundEnabled: true,
      synthetic: true,
      sourceSha: 'a'.repeat(40)
    });
    expect(JSON.stringify(plan)).not.toMatch(
      /SERVICE_ACCOUNT|GOOGLE_APPLICATION_CREDENTIALS|private_key/u
    );
  });

  it('refuses another project, missing confirmation, or an overlong window', () => {
    expect(() =>
      planC1CalendarSyncBootstrap(
        environment({ GOOGLE_CLOUD_PROJECT: 'beauessence-clinic-staging' }),
        NOW
      )
    ).toThrow(/outside the isolated project/u);
    expect(() =>
      planC1CalendarSyncBootstrap(
        environment({ C1_CALENDAR_SYNC_BOOTSTRAP_CONFIRM: 'NO' }),
        NOW
      )
    ).toThrow(/explicit confirmation/u);
    expect(() =>
      planC1CalendarSyncBootstrap(
        environment({
          C1_CALENDAR_SYNC_EXPIRES_AT: '2026-11-20T12:00:00.000Z'
        }),
        NOW
      )
    ).toThrow(/no more than 31 days/u);
  });
});

describe('C1 Calendar sync renewal', () => {
  const RENEW_NOW = new Date('2026-11-07T12:00:00.000Z');
  const renewEnv = (overrides = {}) =>
    environment({
      C1_CALENDAR_SYNC_EXPIRES_AT: '2026-12-07T12:00:00.000Z',
      C1_CALENDAR_SYNC_OPERATOR: 'operator-a',
      C1_CALENDAR_SYNC_RENEW_REASON: 'owner approved C1 window',
      C1_CALENDAR_SYNC_EXPECTED_VERSION: '1',
      ...overrides
    });
  const config = (overrides = {}) => ({
    synthetic: true,
    activeSourceId: C1_CALENDAR_SYNC_SOURCE_ID,
    expiresAt: '2026-09-30T00:00:00.000Z',
    workerLeaseOwner: null,
    workerLeaseExpiresAt: null,
    version: 1,
    health: 'idle',
    inboundEnabled: true,
    outboundEnabled: true,
    ...overrides
  });

  // Updates are applied to `docs`, so the post-transaction readback sees them.
  function fakeDb(docs, counts = {}) {
    const writes = [];
    const snap = (key) => ({
      exists: docs[key] !== undefined,
      data: () => docs[key]
    });
    return {
      writes,
      docs,
      collection: (name) => ({
        doc: (id) => ({
          key: `${name}/${id}`,
          get: async () => snap(`${name}/${id}`)
        }),
        where: () => ({
          count: () => ({
            get: async () => ({ data: () => ({ count: counts[name] ?? 0 }) })
          })
        })
      }),
      runTransaction: async (callback) =>
        callback({
          get: async (ref) => snap(ref.key),
          update: (ref, data) => {
            writes.push(['update', ref.key, data]);
            docs[ref.key] = { ...docs[ref.key], ...data };
          },
          create: (ref, data) => writes.push(['create', ref.key, data])
        })
    };
  }
  const state = (configOverrides, source = { synthetic: true }) => ({
    'calendar_pilot_configuration/active': config(configOverrides),
    [`calendar_pilot_sources/${C1_CALENDAR_SYNC_SOURCE_ID}`]: source
  });
  const renew = (db, overrides, now = RENEW_NOW) =>
    renewC1CalendarSync(renewEnv(overrides), now, db);
  let stderr;
  beforeEach(() => {
    stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });
  afterEach(() => vi.restoreAllMocks());

  it('renews expiry only, keeps the version fence, and writes an audit', async () => {
    const db = fakeDb(state());
    const result = await renew(db);
    expect(db.writes).toHaveLength(2);
    expect(db.writes[0]).toEqual([
      'update',
      'calendar_pilot_configuration/active',
      { expiresAt: '2026-12-07T12:00:00.000Z' }
    ]);
    expect(db.writes[1][0]).toBe('create');
    expect(db.writes[1][2]).toMatchObject({
      action: 'c1_calendar_sync_renewed',
      previousExpiresAt: '2026-09-30T00:00:00.000Z',
      expiresAt: '2026-12-07T12:00:00.000Z',
      operator: 'operator-a',
      reason: 'owner approved C1 window',
      previousInboundEnabled: true,
      previousOutboundEnabled: true,
      switchesRestored: false
    });
    expect(result).toMatchObject({
      expiresAt: '2026-12-07T12:00:00.000Z',
      version: 1,
      inboundEnabled: true,
      outboundEnabled: true
    });
  });

  it('renews before expiry without touching version, switches or health', async () => {
    const db = fakeDb(
      state({ expiresAt: '2026-12-01T00:00:00.000Z', health: 'healthy' })
    );
    const result = await renew(db);
    expect(db.writes[0][2]).toEqual({ expiresAt: '2026-12-07T12:00:00.000Z' });
    expect(result).toMatchObject({ version: 1, health: 'healthy' });
  });

  it('prints pending candidates and queued outbox jobs before renewing', async () => {
    const db = fakeDb(state(), {
      calendar_pilot_candidates: 2,
      calendar_pilot_outbox: 3
    });
    const result = await renew(db);
    expect(stderr).toHaveBeenCalledWith(
      `${JSON.stringify({ pendingCandidates: 2, queuedOutboxJobs: 3 })}\n`
    );
    expect(result).toMatchObject({ pendingCandidates: 2, queuedOutboxJobs: 3 });
  });

  // What calendar-pilot-runtime acquire() writes on its first run after expiry,
  // whatever the switches were before: a manual stop without disabledAt looks
  // exactly like this.
  const expiredByWorker = {
    health: 'expired',
    inboundEnabled: false,
    outboundEnabled: false
  };

  it('does not re-enable an expired-by-worker config without explicit consent', async () => {
    const db = fakeDb(state(expiredByWorker));
    await expect(renew(db)).rejects.toThrow(/sync is still disabled/u);
    expect(db.writes[0][2]).toEqual({ expiresAt: '2026-12-07T12:00:00.000Z' });
    expect(db.writes[1][2]).toMatchObject({
      previousHealth: 'expired',
      previousInboundEnabled: false,
      previousOutboundEnabled: false,
      switchesRestored: false
    });
    expect(db.docs['calendar_pilot_configuration/active']).toMatchObject({
      inboundEnabled: false,
      outboundEnabled: false
    });
  });

  it('re-enables sync in the same transaction only with C1_CALENDAR_SYNC_RESTORE_SWITCHES=YES', async () => {
    const db = fakeDb(state(expiredByWorker));
    const result = await renew(db, {
      C1_CALENDAR_SYNC_RESTORE_SWITCHES: 'YES'
    });
    expect(db.writes[0][2]).toEqual({
      expiresAt: '2026-12-07T12:00:00.000Z',
      inboundEnabled: true,
      outboundEnabled: true,
      health: 'idle'
    });
    expect(db.writes[1][2]).toMatchObject({
      action: 'c1_calendar_sync_renewed',
      previousHealth: 'expired',
      previousInboundEnabled: false,
      previousOutboundEnabled: false,
      switchesRestored: true
    });
    expect(result).toMatchObject({
      version: 1,
      health: 'idle',
      inboundEnabled: true,
      outboundEnabled: true
    });
  });

  it.each([
    ['a recorded disabledAt', { disabledAt: '2026-09-29T00:00:00.000Z' }],
    ['health that is not expired', { health: 'degraded' }],
    ['only one switch off', { outboundEnabled: true }]
  ])(
    'refuses consent before writing when the config has %s',
    async (_name, overrides) => {
      // Writing first would spend the ceiling and leave no scripted way back.
      const db = fakeDb(state({ ...expiredByWorker, ...overrides }));
      await expect(
        renew(db, { C1_CALENDAR_SYNC_RESTORE_SWITCHES: 'YES' })
      ).rejects.toThrow(/C1_CALENDAR_SYNC_RESTORE_SWITCHES/u);
      expect(db.writes).toEqual([]);
    }
  );

  it('reopens switches at an unchanged expiry only with consent', async () => {
    // A renewal without consent already reached the ceiling and left sync off.
    const now = new Date('2027-03-20T00:00:00.000Z');
    const atCeiling = {
      ...expiredByWorker,
      expiresAt: '2027-03-31T04:51:37.000Z'
    };
    const ceilingEnv = { C1_CALENDAR_SYNC_EXPIRES_AT: '2027-03-31T04:51:37Z' };
    const refused = fakeDb(state(atCeiling));
    await expect(renew(refused, ceilingEnv, now)).rejects.toThrow(/later/u);
    expect(refused.writes).toEqual([]);

    const db = fakeDb(state(atCeiling));
    const result = await renew(
      db,
      { ...ceilingEnv, C1_CALENDAR_SYNC_RESTORE_SWITCHES: 'YES' },
      now
    );
    expect(db.writes[0][2]).toEqual({
      expiresAt: '2027-03-31T04:51:37Z',
      inboundEnabled: true,
      outboundEnabled: true,
      health: 'idle'
    });
    expect(db.writes[1][2]).toMatchObject({
      action: 'c1_calendar_sync_renewed',
      previousExpiresAt: '2027-03-31T04:51:37.000Z',
      previousInboundEnabled: false,
      previousOutboundEnabled: false,
      switchesRestored: true
    });
    expect(result).toMatchObject({
      inboundEnabled: true,
      outboundEnabled: true
    });
  });

  it('fails on a manual stop without disabledAt renewed before expiry', async () => {
    const db = fakeDb(
      state({
        expiresAt: '2026-12-01T00:00:00.000Z',
        health: 'healthy',
        inboundEnabled: false,
        outboundEnabled: false
      })
    );
    await expect(renew(db)).rejects.toThrow(/sync is still disabled/u);
    expect(db.writes[0][2]).toEqual({ expiresAt: '2026-12-07T12:00:00.000Z' });
  });

  it('keeps a manual kill switch off and fails when sync stays disabled', async () => {
    const db = fakeDb(
      state({
        health: 'expired',
        inboundEnabled: false,
        outboundEnabled: false,
        disabledAt: '2026-09-29T00:00:00.000Z'
      })
    );
    await expect(renew(db)).rejects.toThrow(/sync is still disabled/u);
    expect(db.writes[0][2]).toEqual({ expiresAt: '2026-12-07T12:00:00.000Z' });
    expect(db.docs['calendar_pilot_configuration/active']).toMatchObject({
      inboundEnabled: false,
      outboundEnabled: false
    });
  });

  it('renews to the approved 2027-03-31 ceiling in one step, and no further', async () => {
    // The 2026-12-25 window: more than 31 days before the ceiling.
    const now = new Date('2026-12-25T05:00:00.000Z');
    const current = { expiresAt: '2026-12-31T04:51:37.000Z' };
    expect(C1_CALENDAR_SYNC_MAX_EXPIRES_AT).toBe('2027-03-31T04:51:37Z');
    const atCeiling = fakeDb(state(current));
    await renew(
      atCeiling,
      { C1_CALENDAR_SYNC_EXPIRES_AT: '2027-03-31T04:51:37Z' },
      now
    );
    expect(atCeiling.writes[0][2]).toEqual({
      expiresAt: '2027-03-31T04:51:37Z'
    });
    for (const expiresAt of ['2027-03-31T04:51:38Z', '2027-04-30T00:00:00Z']) {
      const db = fakeDb(state(current));
      await expect(
        renew(db, { C1_CALENDAR_SYNC_EXPIRES_AT: expiresAt }, now)
      ).rejects.toThrow(/approved ceiling/u);
      expect(db.writes).toEqual([]);
    }
  });

  it('refuses a renewal that does not move expiry later', async () => {
    const db = fakeDb(state({ expiresAt: '2026-12-07T12:00:00.000Z' }));
    await expect(renew(db)).rejects.toThrow(/later/u);
    expect(db.writes).toEqual([]);
  });

  it.each([
    ['non-synthetic config', { synthetic: false }],
    ['other source', { activeSourceId: 'other' }],
    ['held lease', { workerLeaseOwner: 'worker-1' }],
    [
      'a lease expiry without an owner',
      { workerLeaseExpiresAt: '2026-11-07T12:05:00.000Z' }
    ],
    ['another version than the one read', { version: 2 }]
  ])('refuses %s without writing', async (_name, overrides) => {
    const db = fakeDb(state(overrides));
    await expect(renew(db)).rejects.toThrow();
    expect(db.writes).toEqual([]);
  });

  it('accepts expiry at the exact boundary but refuses malformed expiry', async () => {
    const atBoundary = fakeDb(state({ expiresAt: RENEW_NOW.toISOString() }));
    await renew(atBoundary);
    expect(atBoundary.writes).toHaveLength(2);

    for (const expiresAt of [undefined, '', '2026-02-30T12:00:00Z']) {
      const db = fakeDb(state({ expiresAt }));
      await expect(renew(db)).rejects.toThrow(/valid current expiry/u);
      expect(db.writes).toEqual([]);
    }
  });

  it('refuses a non-synthetic source or missing documents', async () => {
    const bad = fakeDb(state({}, { synthetic: false }));
    await expect(renew(bad)).rejects.toThrow(/non-C1 state/u);
    const none = fakeDb({});
    await expect(renew(none)).rejects.toThrow(/existing state/u);
    expect(bad.writes.concat(none.writes)).toEqual([]);
  });

  it('matches the runtime worker-lease predicate', () => {
    for (const workerLeaseOwner of [null, undefined, 'worker-1', ''])
      for (const workerLeaseExpiresAt of [
        null,
        undefined,
        '2026-11-07T12:05:00Z'
      ])
        // An extra lease-like field turns this red if the runtime starts reading it.
        for (const workerLeaseAcquiredAt of [undefined, 'x']) {
          const configuration = {
            workerLeaseOwner,
            workerLeaseExpiresAt,
            workerLeaseAcquiredAt
          };
          expect(hasCalendarPilotWorkerLease(configuration)).toBe(
            runtimeHasLease(configuration)
          );
        }
  });

  it('requires an exact expected version', async () => {
    for (const expectedVersion of [undefined, '', '1.0', '-1', 'one']) {
      const db = fakeDb(state());
      await expect(
        renew(db, { C1_CALENDAR_SYNC_EXPECTED_VERSION: expectedVersion })
      ).rejects.toThrow(/C1_CALENDAR_SYNC_EXPECTED_VERSION/u);
      expect(db.writes).toEqual([]);
    }
  });

  it('refuses more than millisecond precision in the renewal expiry', async () => {
    const db = fakeDb(state());
    await expect(
      renew(db, { C1_CALENDAR_SYNC_EXPIRES_AT: '2026-12-07T12:00:00.0009Z' })
    ).rejects.toThrow(/millisecond/u);
    expect(db.writes).toEqual([]);
    await renew(db, {
      C1_CALENDAR_SYNC_EXPIRES_AT: '2026-12-07T12:00:00.123Z'
    });
    expect(db.writes).toHaveLength(2);
  });

  it('refuses an expiry that has passed or a missing operator', async () => {
    const db = fakeDb(state());
    await expect(
      renew(db, { C1_CALENDAR_SYNC_EXPIRES_AT: '2026-11-07T12:00:00.000Z' })
    ).rejects.toThrow(/must be future/u);
    await expect(renew(db, { C1_CALENDAR_SYNC_OPERATOR: '' })).rejects.toThrow(
      /OPERATOR/u
    );
    expect(db.writes).toEqual([]);
  });
});
