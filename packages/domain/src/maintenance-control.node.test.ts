import { describe, expect, it, vi } from 'vitest';
import {
  SharedMaintenanceControl,
  createFirestoreMaintenanceControl,
  firestoreMaintenanceControlReader,
  isMaintenancePaused,
  isMaintenanceWriteAllowed
} from './maintenance-control.node.js';

const NOW = '2026-11-02T00:00:00Z';
const OPEN = {
  underMaintenance: false,
  expiresAtUtc: '2026-11-02T01:00:00Z'
};

const DENIED = [
  undefined,
  null,
  false,
  true,
  {},
  [],
  { ...OPEN, underMaintenance: true },
  { ...OPEN, expiresAtUtc: NOW },
  { ...OPEN, expiresAtUtc: '2026-11-01T23:59:59Z' },
  { ...OPEN, expiresAtUtc: '2026-11-02T09:00:00+08:00' },
  { ...OPEN, expiresAtUtc: '2026-02-30T00:00:00Z' },
  { underMaintenance: false }
];

describe('shared expiring maintenance control', () => {
  it('admits only an explicit unexpired open UTC snapshot', async () => {
    expect(isMaintenanceWriteAllowed(OPEN, NOW)).toBe(true);
    const control = new SharedMaintenanceControl(
      () => Promise.resolve(OPEN),
      () => NOW
    );
    const write = vi.fn(() => Promise.resolve('synthetic'));
    await expect(control.run(write)).resolves.toBe('synthetic');
    expect(write).toHaveBeenCalledOnce();
    expect(control.inFlightCallbacks).toBe(0);
  });

  it.each(DENIED.map((state) => [state]))(
    'fails closed for control %j',
    async (state: unknown) => {
      const control = new SharedMaintenanceControl(
        () => Promise.resolve(state),
        () => NOW
      );
      const write = vi.fn(() => Promise.resolve());
      await expect(control.run(write)).rejects.toThrow(/Maintenance/);
      expect(write).not.toHaveBeenCalled();
      expect(control.inFlightCallbacks).toBe(0);
    }
  );

  it('refuses an absent reader, failed read or invalid clock', async () => {
    const unreadable = () => Promise.reject(new Error('unreadable'));
    const cases = [
      new SharedMaintenanceControl(),
      new SharedMaintenanceControl(unreadable),
      new SharedMaintenanceControl(
        () => Promise.resolve(OPEN),
        () => 'not-utc'
      )
    ];
    for (const control of cases) {
      await expect(control.assertAvailable()).rejects.toThrow(/Maintenance/);
    }
  });

  it('rechecks expiry instead of caching an earlier open state', async () => {
    let now = NOW;
    const control = new SharedMaintenanceControl(
      () => Promise.resolve(OPEN),
      () => now
    );
    await expect(control.assertAvailable()).resolves.toBeUndefined();
    now = OPEN.expiresAtUtc;
    await expect(control.assertAvailable()).rejects.toThrow(/Maintenance/);
  });

  it('drains old work while refusing new admissions', async () => {
    let state: unknown = OPEN;
    const reader = () => Promise.resolve(state);
    const api = new SharedMaintenanceControl(reader, () => NOW);
    const worker = new SharedMaintenanceControl(reader, () => NOW);
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const admitted = api.run(async () => {
      started.resolve();
      await finish.promise;
      return 'drained';
    });
    await started.promise;
    state = { ...OPEN, underMaintenance: true };
    const scheduledWrite = vi.fn(() => Promise.resolve());
    await expect(worker.run(scheduledWrite)).rejects.toThrow(/Maintenance/);
    expect(scheduledWrite).not.toHaveBeenCalled();
    expect(api.inFlightCallbacks).toBe(1);
    finish.resolve();
    await expect(admitted).resolves.toBe('drained');
    expect(api.inFlightCallbacks).toBe(0);
  });

  it('tracks unresolved admissions and makes release idempotent', async () => {
    const read = Promise.withResolvers<unknown>();
    const control = new SharedMaintenanceControl(
      () => read.promise,
      () => NOW
    );
    const admission = control.run(() => Promise.resolve());
    expect(control.inFlightCallbacks).toBe(1);
    read.resolve(undefined);
    await expect(admission).rejects.toThrow(/Maintenance/);
    expect(control.inFlightCallbacks).toBe(0);
    const release = control.track();
    release();
    release();
    expect(control.inFlightCallbacks).toBe(0);
  });
});

describe('firestore maintenance control reader', () => {
  const fakeDb = (get: () => Promise<{ data(): unknown }>) => ({
    doc: vi.fn((_path: string) => ({ get }))
  });

  it('reads platform_controls/maintenance and admits an open doc', async () => {
    const db = fakeDb(() => Promise.resolve({ data: () => OPEN }));
    const reader = firestoreMaintenanceControlReader(db);
    expect(await reader()).toEqual(OPEN);
    expect(db.doc).toHaveBeenCalledWith('platform_controls/maintenance');
    const control = createFirestoreMaintenanceControl(
      fakeDb(() =>
        Promise.resolve({
          data: () => ({
            underMaintenance: false,
            expiresAtUtc: '2999-01-01T00:00:00Z'
          })
        })
      )
    );
    await expect(control.assertAvailable()).resolves.toBeUndefined();
  });

  it('stays closed for a missing doc or a read error', async () => {
    const missing = createFirestoreMaintenanceControl(
      fakeDb(() => Promise.resolve({ data: () => undefined }))
    );
    await expect(missing.assertAvailable()).rejects.toThrow();
    const broken = createFirestoreMaintenanceControl(
      fakeDb(() => Promise.reject(new Error('unavailable')))
    );
    await expect(broken.assertAvailable()).rejects.toThrow();
  });
});

describe('maintenance read state (staff read-only window)', () => {
  const state = (value: unknown) =>
    new SharedMaintenanceControl(
      () => Promise.resolve(value),
      () => NOW
    );

  it('is open or paused only for a well-formed document', async () => {
    await expect(state(OPEN).readState()).resolves.toBe('open');
    await expect(
      state({ ...OPEN, underMaintenance: true }).readState()
    ).resolves.toBe('paused');
  });

  it.each([
    undefined,
    null,
    true,
    [],
    { underMaintenance: true },
    { underMaintenance: true, expiresAtUtc: 'not-a-time' },
    { ...OPEN, expiresAtUtc: NOW }
  ])('is unknown, never paused, for %j', async (value) => {
    expect(isMaintenancePaused(value)).toBe(false);
    await expect(state(value).readState()).rejects.toThrow();
  });

  it('is unknown when the read fails', async () => {
    await expect(
      new SharedMaintenanceControl(() =>
        Promise.reject(new Error('synthetic'))
      ).readState()
    ).rejects.toThrow('Maintenance control is unavailable.');
  });
});
