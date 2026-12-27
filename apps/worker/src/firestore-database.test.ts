import { Server } from 'node:http';

import { INVALID_FIRESTORE_DATABASE_ID } from '@beauessence/domain/firestore-database.node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { firestoreBackupWatch } from './backup-watch.js';
import { startCalendarPilotWorker } from './calendar-sync/calendar-pilot-main.js';
import { openFirestore } from './firestore-database.js';
import { startInternalTestOutboxWorker } from './internal-test-outbox-main.js';

vi.mock('./backup-watch.js', () => ({ firestoreBackupWatch: vi.fn() }));

const EMULATOR = {
  GOOGLE_CLOUD_PROJECT: 'synthetic-database-setting',
  FIRESTORE_EMULATOR_HOST: '127.0.0.1:1'
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('FIRESTORE_DATABASE_ID in the workers', () => {
  it.each([
    ['unset', {}, '(default)'],
    ['empty', { FIRESTORE_DATABASE_ID: '' }, '(default)'],
    [
      'a restored database',
      { FIRESTORE_DATABASE_ID: 'restore-synthetic' },
      'restore-synthetic'
    ]
  ])('opens and names the database when it is %s', (_name, env, databaseId) => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', EMULATOR.GOOGLE_CLOUD_PROJECT);
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const db = openFirestore('synthetic-worker', env);
    const lines = stdout.mock.calls.map(([line]) => String(line));
    stdout.mockRestore();
    expect(db.databaseId).toBe(databaseId);
    expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([
      {
        severity: 'INFO',
        service: 'synthetic-worker',
        event: 'firestore_database_opened',
        databaseId
      }
    ]);
  });

  it.each([
    ['(default)', {}],
    ['restore-synthetic', { FIRESTORE_DATABASE_ID: 'restore-synthetic' }]
  ])('looks for the backups of %s when that is open', (databaseId, setting) => {
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const listen = vi
      .spyOn(Server.prototype, 'listen')
      .mockImplementation(function (this: Server) {
        return this;
      });
    startInternalTestOutboxWorker({
      GOOGLE_CLOUD_PROJECT: 'beauessence-clinic-stg-test',
      INTERNAL_TEST_OUTBOX_EXECUTION: 'cloud',
      INTERNAL_TEST_OUTBOX_PROCESSING_ENABLED: 'false',
      GOOGLE_CALENDAR_INTEGRATION_MODE: 'test',
      GOOGLE_CALENDAR_AUTH: 'CLOUD_ADC',
      GOOGLE_CALENDAR_ID: 'synthetic-calendar',
      INTERNAL_TEST_SOURCE_SHA: 'a'.repeat(40),
      ...setting
    });
    expect(listen).toHaveBeenCalledOnce();
    expect(firestoreBackupWatch).toHaveBeenLastCalledWith(databaseId);
  });

  it('does not start the outbox worker on a malformed id', () => {
    expect(() =>
      startInternalTestOutboxWorker({
        ...EMULATOR,
        FIRESTORE_DATABASE_ID: 'Restore Synthetic'
      })
    ).toThrow(INVALID_FIRESTORE_DATABASE_ID);
  });

  it('does not start the inbound sync worker on a malformed id', () => {
    vi.stubEnv('FIRESTORE_DATABASE_ID', 'Restore Synthetic');
    const error = vi.spyOn(console, 'error').mockReturnValue();
    expect(() => startCalendarPilotWorker()).toThrow(
      INVALID_FIRESTORE_DATABASE_ID
    );
    expect(JSON.parse(String(error.mock.calls[0]?.[0]))).toMatchObject({
      event: 'worker_startup_failed',
      errorCode: 'firestore_database_id_invalid'
    });
  });
});
