import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  BACKUP_MAX_AGE_HOURS,
  DAILY_BACKUP_RETENTION,
  INSPECT_USAGE,
  PITR_RETENTION,
  assembleInternalTestBackupEvidence,
  evaluateInternalTestBackup,
  internalTestBackupCollectCommands,
  planInternalTestRestore,
  runInternalTestBackupCli
} from './internal-test-backup-inspect.mjs';

const isolated = 'beauessence-clinic-stg-c1a01';
const HEAD = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const PACKET = {
  sha: HEAD,
  projectId: isolated,
  destinationDatabase: 'c5restore-drill',
  snapshotTime: '2026-09-14T00:00:00.000Z',
  operator: 'clinic-operator',
  approver: 'clinic-owner'
};

const DEFAULT_DATABASE = {
  name: `projects/${isolated}/databases/(default)`,
  locationId: 'asia-east1',
  type: 'FIRESTORE_NATIVE',
  pointInTimeRecoveryEnablement: 'POINT_IN_TIME_RECOVERY_ENABLED',
  deleteProtectionState: 'DELETE_PROTECTION_ENABLED',
  versionRetentionPeriod: PITR_RETENTION
};
// What a restore drill leaves beside the live database.
const CLONE = {
  ...DEFAULT_DATABASE,
  name: `projects/${isolated}/databases/c5restore-drill`,
  pointInTimeRecoveryEnablement: 'POINT_IN_TIME_RECOVERY_DISABLED',
  deleteProtectionState: 'DELETE_PROTECTION_DISABLED'
};

const NOW = '2026-09-15T12:00:00.000Z';
// Shape of projects.locations.backups; the database is the source.
const BACKUP = {
  name: `projects/${isolated}/locations/asia-east1/backups/synthetic-1`,
  database: DEFAULT_DATABASE.name,
  snapshotTime: '2026-09-15T01:00:00.123456Z',
  expireTime: '2026-10-15T01:00:00.123456Z',
  state: 'READY'
};

function passingSnapshot(overrides = {}) {
  return {
    projectId: isolated,
    databases: [DEFAULT_DATABASE],
    backupSchedules: [
      {
        retention: DAILY_BACKUP_RETENTION,
        dailyRecurrence: {}
      }
    ],
    backups: [BACKUP],
    ...overrides
  };
}

describe('internalTestBackupCollectCommands', () => {
  it('prints read-only C1 commands and refuses staging', () => {
    const commands = internalTestBackupCollectCommands(isolated);
    expect(commands[0]).toContain(`--project=${isolated}`);
    expect(commands[1]).toContain('backups schedules list');
    expect(commands[2]).toBe(
      `gcloud firestore backups list --location=asia-east1 --project=${isolated} --format=json`
    );
    expect(commands.join('\n')).not.toMatch(
      /terraform apply|databases clone|firebase deploy|backups delete/
    );
    expect(() =>
      internalTestBackupCollectCommands('beauessence-clinic-staging')
    ).toThrow(/beauessence-clinic-staging/);
  });
});

describe('evaluateInternalTestBackup', () => {
  it('passes native PITR plus a 30-day daily schedule on isolated C1', () => {
    const evidence = assembleInternalTestBackupEvidence(passingSnapshot());
    expect(evaluateInternalTestBackup(evidence, NOW)).toEqual({
      ok: true,
      issues: []
    });
  });

  it('fails closed when the daily schedule is missing', () => {
    const evidence = assembleInternalTestBackupEvidence(
      passingSnapshot({ backupSchedules: [] })
    );
    const result = evaluateInternalTestBackup(evidence, NOW);
    expect(result.ok).toBe(false);
    expect(result.issues.join('\n')).toMatch(/daily schedule/);
    expect(result.issues.join('\n')).toMatch(/exact-SHA packet/);
  });

  const inspect = (databases) =>
    evaluateInternalTestBackup(
      assembleInternalTestBackupEvidence(passingSnapshot({ databases })),
      NOW
    );

  it('reads the (default) database when a restored clone is listed first', () => {
    expect(inspect([CLONE, DEFAULT_DATABASE])).toEqual({
      ok: true,
      issues: []
    });
  });

  it('does not let a healthy clone hide an unprotected (default) database', () => {
    const result = inspect([
      { ...DEFAULT_DATABASE, name: CLONE.name },
      { ...CLONE, name: DEFAULT_DATABASE.name }
    ]);
    expect(result.issues).toEqual([
      'internal-test backup requires PITR enabled.',
      'internal-test backup requires delete protection.'
    ]);
  });

  it.each([
    ['only a clone', [CLONE]],
    ['an unnamed database', [{ ...DEFAULT_DATABASE, name: undefined }]],
    ['no database', []]
  ])('fails when the snapshot holds %s', (_label, databases) => {
    expect(inspect(databases).issues[0]).toMatch(/no \(default\) database/);
  });

  it('refuses the (default) database of another project', () => {
    const result = inspect([
      {
        ...DEFAULT_DATABASE,
        name: 'projects/beauessence-clinic-stg-c1a02/databases/(default)'
      }
    ]);
    expect(result.issues).toEqual([
      expect.stringMatching(/c1a02.*not project beauessence-clinic-stg-c1a01/)
    ]);
  });

  it('reads the expected project whichever (default) database is listed first', () => {
    const other = {
      ...CLONE,
      name: 'projects/beauessence-clinic-stg-c1a02/databases/(default)'
    };
    expect(inspect([other, DEFAULT_DATABASE])).toEqual({
      ok: true,
      issues: []
    });
    expect(inspect([DEFAULT_DATABASE, other])).toEqual({
      ok: true,
      issues: []
    });
  });

  const inspectBackups = (backups, nowUtc = NOW) =>
    evaluateInternalTestBackup(
      assembleInternalTestBackupEvidence(passingSnapshot({ backups })),
      nowUtc
    );

  it('fails when the settings are on but no backup list was given', () => {
    expect(inspectBackups(undefined).issues).toEqual([
      expect.stringMatching(/no backup list/)
    ]);
  });

  it.each([
    ['no backup at all', []],
    ['only an unfinished backup', [{ ...BACKUP, state: 'CREATING' }]],
    ['only an unavailable backup', [{ ...BACKUP, state: 'NOT_AVAILABLE' }]],
    ['only a clone backup', [{ ...BACKUP, database: CLONE.name }]],
    [
      'only a backup of another project',
      [
        {
          ...BACKUP,
          database: 'projects/beauessence-clinic-stg-c1a02/databases/(default)'
        }
      ]
    ]
  ])('fails when the list holds %s', (_label, backups) => {
    expect(inspectBackups(backups).issues).toEqual([
      expect.stringMatching(/no READY backup/)
    ]);
  });

  it('judges the newest READY backup, in any order and wrapped as in REST', () => {
    const old = { ...BACKUP, snapshotTime: '2026-08-20T01:00:00Z' };
    for (const backups of [
      [old, BACKUP],
      [BACKUP, old],
      { backups: [old, BACKUP] }
    ])
      expect(inspectBackups(backups)).toEqual({ ok: true, issues: [] });
    expect(inspectBackups([old]).issues).toEqual([
      expect.stringMatching(/older than 48 hours/)
    ]);
  });

  it('allows the longest gap a daily schedule can leave, and no more', () => {
    expect(BACKUP_MAX_AGE_HOURS).toBe(48);
    const taken = [{ ...BACKUP, snapshotTime: '2026-09-13T12:00:00.000Z' }];
    expect(inspectBackups(taken).ok).toBe(true);
    expect(inspectBackups(taken, '2026-09-15T12:00:00.001Z').ok).toBe(false);
  });

  it.each([undefined, 'yesterday', '2026-09-16T00:00:00Z'])(
    'fails on a backup time of %s',
    (snapshotTime) => {
      expect(inspectBackups([{ ...BACKUP, snapshotTime }]).ok).toBe(false);
    }
  );

  it('refuses staging and in-place production-shaped project ids', () => {
    const staging = evaluateInternalTestBackup(
      assembleInternalTestBackupEvidence(
        passingSnapshot({ projectId: 'beauessence-clinic-staging' })
      )
    );
    expect(staging.ok).toBe(false);
    expect(staging.issues.join('\n')).toMatch(/beauessence-clinic-staging/);
  });
});

describe('planInternalTestRestore', () => {
  it.each(['2026-02-30T00:00:00Z', '2026-02-28T24:00:00Z'])(
    'refuses a normalized rather than real snapshot date %s',
    (snapshotTime) => {
      expect(() =>
        planInternalTestRestore({ ...PACKET, snapshotTime }, HEAD)
      ).toThrow(/whole-minute UTC/);
    }
  );

  it.each([
    'Sep 21 2026 GMT',
    '2026-09-21T24:00:00Z',
    '2026-09-21T08:00:00+08:00'
  ])('refuses a noncanonical restore clock %s', (nowUtc) => {
    expect(() => planInternalTestRestore(PACKET, HEAD, nowUtc)).toThrow(
      /parseable clock/
    );
  });

  it('accepts a real leap day without enabling execution', () => {
    expect(
      planInternalTestRestore(
        { ...PACKET, snapshotTime: '2028-02-29T00:00:00Z' },
        HEAD,
        '2028-03-01T00:00:00.123456Z'
      ).execute
    ).toBe(false);
  });

  it('prints execute:false clone onto a new database', () => {
    const plan = planInternalTestRestore(PACKET, HEAD);
    expect(plan.execute).toBe(false);
    expect(plan.cloneCommand).toContain(
      '--destination-database=c5restore-drill'
    );
    expect(plan.cloneCommand).toContain(`--project=${isolated}`);
    expect(plan.cloneCommand).not.toMatch(/--destination-database=\(default\)/);
    expect(plan.cloneCommand).not.toContain('beauessence-clinic-staging');
  });

  it('refuses in-place default, live staging, and a stale SHA', () => {
    expect(() =>
      planInternalTestRestore(
        { ...PACKET, destinationDatabase: '(default)' },
        HEAD
      )
    ).toThrow(/in-place/);
    expect(() =>
      planInternalTestRestore(
        { ...PACKET, projectId: 'beauessence-clinic-staging' },
        HEAD
      )
    ).toThrow(/beauessence-clinic-staging/);
    expect(() =>
      planInternalTestRestore(
        { ...PACKET, sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
        HEAD
      )
    ).toThrow(/not this HEAD/);
  });

  it('names the source database with the official --source-database syntax', () => {
    const plan = planInternalTestRestore(PACKET, HEAD);
    expect(plan.cloneCommand).toBe(
      `gcloud firestore databases clone --source-database='projects/${isolated}/databases/(default)' --destination-database=c5restore-drill --snapshot-time=2026-09-14T00:00:00.000Z --project=${isolated}`
    );
    // The positional form the helper used to print is rejected by gcloud.
    expect(plan.cloneCommand).not.toMatch(/clone \(default\)/);
  });

  it.each([
    '2026-09-14T00:00:30.000Z',
    '2026-09-14T00:00:00.500Z',
    '2026-09-14T08:00:00+08:00',
    '2026-09-14'
  ])('refuses non-whole-minute or non-UTC snapshot %s', (snapshotTime) => {
    expect(() =>
      planInternalTestRestore({ ...PACKET, snapshotTime }, HEAD)
    ).toThrow(/whole-minute UTC/);
  });

  it('accepts a snapshot inside the seven-day PITR window', () => {
    expect(
      planInternalTestRestore(PACKET, HEAD, '2026-09-21T00:00:00.000Z').execute
    ).toBe(false);
  });

  it.each([
    ['older than seven days', '2026-09-21T00:00:00.001Z'],
    ['in the future', '2026-09-13T23:59:00.000Z']
  ])('refuses a snapshot %s', (_label, nowUtc) => {
    expect(() => planInternalTestRestore(PACKET, HEAD, nowUtc)).toThrow(
      /last seven days/
    );
  });
});

describe('internal-test backup inspect source', () => {
  it('does not apply, clone, or shell out', () => {
    const source = readFileSync(
      join(
        dirname(fileURLToPath(import.meta.url)),
        'internal-test-backup-inspect.mjs'
      ),
      'utf8'
    );
    expect(source).not.toMatch(
      /execFile|spawnSync|terraform apply|firebase deploy/
    );
  });
});

describe('runInternalTestBackupCli', () => {
  it('exits 2 without mutating when the packet is missing', () => {
    let stderr = '';
    const code = runInternalTestBackupCli({
      argv: [],
      env: {},
      stdout: { write() {} },
      stderr: {
        write(chunk) {
          stderr += chunk;
        }
      }
    });
    expect(code).toBe(2);
    expect(stderr).toBe(INSPECT_USAGE);
  });

  it('prints the three commands that fill the snapshot, for this project only', () => {
    const run = (...argv) => {
      const output = { stdout: '', stderr: '' };
      const code = runInternalTestBackupCli({
        argv: ['--', ...argv],
        env: {},
        stdout: { write: (chunk) => (output.stdout += chunk) },
        stderr: { write: (chunk) => (output.stderr += chunk) }
      });
      return { code, ...output };
    };
    const { code, stdout } = run('commands', isolated);
    expect(code).toBe(0);
    expect(stdout.trimEnd().split('\n')).toEqual(
      internalTestBackupCollectCommands(isolated)
    );
    for (const project of [undefined, 'beauessence-clinic-staging'])
      expect(run('commands', project)).toMatchObject({ code: 2, stdout: '' });
  });

  it('inspects a snapshot without calling gcloud', () => {
    let stdout = '';
    const code = runInternalTestBackupCli({
      argv: ['--', 'inspect', 'snapshot.json'],
      env: {},
      stdout: {
        write(chunk) {
          stdout += chunk;
        }
      },
      stderr: { write() {} },
      readFile: () => JSON.stringify(passingSnapshot()),
      now: () => NOW
    });
    expect(code).toBe(0);
    expect(JSON.parse(stdout).execute).toBe(false);
    expect(JSON.parse(stdout).result.ok).toBe(true);
  });
});
