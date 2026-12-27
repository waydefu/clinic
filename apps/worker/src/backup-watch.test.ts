import { describe, expect, it, vi } from 'vitest';

import {
  createBackupWatch,
  listFirestoreBackups,
  type BackupSummary
} from './backup-watch.js';

const HOUR = 3_600_000;
const START = Date.parse('2026-12-27T00:00:00Z');
const backup = (
  hoursOld: number,
  state = 'READY',
  database = 'projects/synthetic-project/databases/(default)'
): BackupSummary => ({
  database,
  state,
  snapshotAtMs: START - hoursOld * HOUR
});

function watchOf(answers: (readonly BackupSummary[] | 'error')[]) {
  let nowMs = START;
  const listBackups = vi.fn(() => {
    const answer = answers.length > 1 ? answers.shift() : answers[0];
    return answer === 'error' || answer === undefined
      ? Promise.reject(new Error('synthetic private detail'))
      : Promise.resolve(answer);
  });
  return {
    watch: createBackupWatch({
      databaseId: '(default)',
      listBackups,
      nowMs: () => nowMs
    }),
    listBackups,
    pass: (ms: number) => {
      nowMs += ms;
    }
  };
}

describe('backup watch', () => {
  it.each([
    ['a READY backup of yesterday', [backup(30)], undefined],
    ['the newest of several', [backup(300), backup(20)], undefined],
    ['no backup at all', [], 'BACKUP_FAILED'],
    ['only one older than 48 hours', [backup(49)], 'BACKUP_FAILED'],
    ['one still being made', [backup(1, 'CREATING')], 'BACKUP_FAILED'],
    [
      'one that is not available',
      [backup(1, 'NOT_AVAILABLE')],
      'BACKUP_FAILED'
    ],
    [
      'one without a snapshot time',
      [{ ...backup(1), snapshotAtMs: Number.NaN }],
      'BACKUP_FAILED'
    ],
    [
      'only one of another database',
      [
        backup(1, 'READY', 'projects/synthetic-project/databases/restored-copy')
      ],
      'BACKUP_FAILED'
    ]
  ])('judges %s', async (_label, backups, issue) => {
    await expect(watchOf([backups]).watch()).resolves.toBe(issue);
  });

  it('reads the list once an hour while it is good', async () => {
    const { watch, listBackups, pass } = watchOf([[backup(1)]]);
    for (let minute = 0; minute < 60; minute += 1) {
      await expect(watch()).resolves.toBeUndefined();
      pass(60_000);
    }
    expect(listBackups).toHaveBeenCalledTimes(1);
    await watch();
    expect(listBackups).toHaveBeenCalledTimes(2);
  });

  it('repeats the problem on every drain and stops once a backup is there', async () => {
    const { watch, pass } = watchOf([[], [], [backup(0)]]);
    await expect(watch()).resolves.toBe('BACKUP_FAILED');
    pass(60_000);
    await expect(watch()).resolves.toBe('BACKUP_FAILED');
    pass(60_000);
    await expect(watch()).resolves.toBeUndefined();
  });

  it('notices when the backup it knows of has become too old', async () => {
    const { watch, pass } = watchOf([[backup(47)]]);
    await expect(watch()).resolves.toBeUndefined();
    pass(HOUR);
    await expect(watch()).resolves.toBe('BACKUP_FAILED');
  });

  it('keeps an earlier good answer when one read fails, and says so when there is none', async () => {
    const known = watchOf([[backup(1)], 'error']);
    await expect(known.watch()).resolves.toBeUndefined();
    known.pass(2 * HOUR);
    await expect(known.watch()).resolves.toBeUndefined();
    known.pass(46 * HOUR);
    await expect(known.watch()).resolves.toBe('BACKUP_CHECK_FAILED');
    await expect(watchOf(['error']).watch()).resolves.toBe(
      'BACKUP_CHECK_FAILED'
    );
  });

  it('does not wait for a list that never comes', async () => {
    const watch = createBackupWatch({
      databaseId: '(default)',
      listBackups: () => new Promise(() => undefined),
      deadlineMs: 5
    });
    await expect(watch()).resolves.toBe('BACKUP_CHECK_FAILED');
  });
});

describe('Firestore backup list', () => {
  const client = (response: unknown) => {
    const listBackups = vi.fn(() => Promise.resolve([response]));
    return {
      listBackups,
      admin: {
        getProjectId: () => Promise.resolve('synthetic-project'),
        listBackups
      } as unknown as Parameters<typeof listFirestoreBackups>[0]
    };
  };

  it('asks for the metadata where the database is', async () => {
    const { admin, listBackups } = client({
      backups: [
        {
          database: 'projects/synthetic-project/databases/(default)',
          state: 'READY',
          snapshotTime: { seconds: String(START / 1000), nanos: 0 }
        }
      ],
      unreachable: []
    });
    await expect(listFirestoreBackups(admin)).resolves.toEqual([backup(0)]);
    expect(listBackups).toHaveBeenCalledWith({
      parent: 'projects/synthetic-project/locations/asia-east1'
    });
  });

  it('does not take an unreachable location for an empty list', async () => {
    const { admin } = client({
      backups: [],
      unreachable: ['projects/synthetic-project/locations/asia-east1']
    });
    await expect(listFirestoreBackups(admin)).rejects.toThrow(/unreachable/);
  });
});
