import { readFileSync } from 'node:fs';

import { isDirectRun } from './direct-run.mjs';
import { isUtcIsoTimestamp } from '../apps/web/public/vendor/domain/timestamp.js';

import {
  FORBIDDEN_STAGING_PROJECT,
  isIsolatedC1ProjectId,
  isolatedC1ProjectIdError
} from './isolated-c1-project-id.mjs';

export const PITR_RETENTION = '604800s';
export const DAILY_BACKUP_RETENTION = '2592000s';
// Backups run once a day, at a different time each day
// (docs/runbooks/backup-and-restore.md section 3;
// https://docs.cloud.google.com/firestore/native/docs/backups, 2026-12-23), so
// two in a row can be almost two days apart. Older than that, a day was missed.
export const BACKUP_MAX_AGE_HOURS = 48;
const DESTINATION_PATTERN = /^[a-z][a-z0-9-]{2,61}[a-z0-9]$/;
// PITR clone accepts only whole-minute UTC timestamps, at most seven days back
// (https://docs.cloud.google.com/firestore/native/docs/use-pitr, 2026-09-22).
export const WHOLE_MINUTE_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00(?:\.000)?Z$/;
export const PITR_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export function internalTestBackupCollectCommands(projectId) {
  if (projectId === FORBIDDEN_STAGING_PROJECT) {
    throw new Error(
      isolatedC1ProjectIdError(projectId, 'internal-test backup inspect')
    );
  }
  if (!isIsolatedC1ProjectId(projectId)) {
    throw new Error(
      isolatedC1ProjectIdError(projectId, 'internal-test backup inspect')
    );
  }
  return [
    `gcloud firestore databases list --project=${projectId} --format=json`,
    `gcloud firestore backups schedules list --database='(default)' --project=${projectId} --format=json`,
    // https://docs.cloud.google.com/sdk/gcloud/reference/firestore/backups/list
    // A backup lives in the location of its database.
    `gcloud firestore backups list --location=asia-east1 --project=${projectId} --format=json`
  ];
}

function databasesFromSnapshot(snapshot) {
  const value = snapshot?.databases ?? snapshot?.firestoreDatabases;
  if (Array.isArray(value)) return value;
  if (Array.isArray(value?.databases)) return value.databases;
  return [];
}

function schedulesFromSnapshot(snapshot) {
  const value = snapshot?.backupSchedules ?? snapshot?.schedules;
  if (Array.isArray(value)) return value;
  if (Array.isArray(value?.backupSchedules)) return value.backupSchedules;
  return [];
}

// Undefined when the snapshot holds no backup list; an empty list is an answer.
function backupsFromSnapshot(snapshot) {
  const value = snapshot?.backups;
  if (Array.isArray(value)) return value;
  return Array.isArray(value?.backups) ? value.backups : undefined;
}

function isDailySchedule(schedule) {
  return (
    schedule?.dailyRecurrence !== undefined ||
    schedule?.daily_recurrence !== undefined
  );
}

// The list can hold restored clones next to the live database, in any order.
// Names are `projects/{project}/databases/{database}`
// (https://docs.cloud.google.com/firestore/docs/reference/rest/v1/projects.databases).
const DEFAULT_DATABASE_SUFFIX = '/databases/(default)';
const defaultDatabaseName = (projectId) =>
  `projects/${projectId}${DEFAULT_DATABASE_SUFFIX}`;

/** The project's own (default) database; else another project's, to be named. */
export function selectDefaultDatabase(databases, projectId) {
  const nameOf = (entry) => String(entry?.name ?? '');
  return (
    databases.find(
      (entry) => nameOf(entry) === defaultDatabaseName(projectId)
    ) ??
    databases.find((entry) => nameOf(entry).endsWith(DEFAULT_DATABASE_SUFFIX))
  );
}

export function defaultDatabaseIssues(databaseName, projectId, label) {
  if (databaseName === undefined) {
    return [
      `${label} found no (default) database in the snapshot; the other checks have nothing to read.`
    ];
  }
  return databaseName === defaultDatabaseName(projectId)
    ? []
    : [`${label} snapshot is for ${databaseName}, not project ${projectId}.`];
}

export function assembleInternalTestBackupEvidence(snapshot) {
  const projectId = String(snapshot?.projectId ?? '').trim();
  const database =
    selectDefaultDatabase(databasesFromSnapshot(snapshot), projectId) ?? {};
  const schedules = schedulesFromSnapshot(snapshot);
  const daily = schedules.find(
    (schedule) =>
      isDailySchedule(schedule) &&
      (schedule.retention === DAILY_BACKUP_RETENTION ||
        schedule.retention === '2592000s')
  );
  // `database`, `state` and `snapshotTime` of
  // https://firebase.google.com/docs/firestore/reference/rest/v1/projects.locations.backups
  const backups = backupsFromSnapshot(snapshot);
  const ready = backups?.filter(
    (backup) =>
      backup?.database === defaultDatabaseName(projectId) &&
      backup.state === 'READY' &&
      isUtcIsoTimestamp(String(backup.snapshotTime))
  );
  return {
    projectId,
    databaseName: database.name,
    region: database.locationId,
    firestoreType: database.type,
    pointInTimeRecovery: database.pointInTimeRecoveryEnablement,
    deleteProtection: database.deleteProtectionState,
    pitrRetention: database.versionRetentionPeriod,
    dailyBackupRetention: daily?.retention,
    scheduleCount: schedules.length,
    backupCount: backups?.length ?? null,
    readyBackupCount: ready?.length ?? null,
    latestReadyBackupAt: ready
      ?.map((backup) => backup.snapshotTime)
      .toSorted((left, right) => Date.parse(left) - Date.parse(right))
      .at(-1)
  };
}

export function evaluateInternalTestBackup(
  evidence,
  nowUtc = new Date().toISOString()
) {
  if (!evidence || typeof evidence !== 'object') {
    return {
      ok: false,
      issues: ['internal-test backup evidence must be a JSON object']
    };
  }
  if (!isUtcIsoTimestamp(nowUtc)) {
    throw new Error('internal-test backup inspect needs a parseable clock.');
  }
  const issues = [];
  const projectId = evidence.projectId;
  if (projectId === FORBIDDEN_STAGING_PROJECT) {
    issues.push(
      isolatedC1ProjectIdError(projectId, 'internal-test backup inspect')
    );
  } else if (!isIsolatedC1ProjectId(projectId)) {
    issues.push(
      isolatedC1ProjectIdError(projectId, 'internal-test backup inspect')
    );
  }
  issues.push(
    ...defaultDatabaseIssues(
      evidence.databaseName,
      projectId,
      'internal-test backup'
    )
  );
  if (evidence.region !== 'asia-east1') {
    issues.push('internal-test backup requires asia-east1.');
  }
  if (evidence.firestoreType !== 'FIRESTORE_NATIVE') {
    issues.push('internal-test backup requires FIRESTORE_NATIVE.');
  }
  if (evidence.pointInTimeRecovery !== 'POINT_IN_TIME_RECOVERY_ENABLED') {
    issues.push('internal-test backup requires PITR enabled.');
  }
  if (evidence.deleteProtection !== 'DELETE_PROTECTION_ENABLED') {
    issues.push('internal-test backup requires delete protection.');
  }
  if (evidence.pitrRetention !== PITR_RETENTION) {
    issues.push(
      `internal-test backup requires PITR retention ${PITR_RETENTION}.`
    );
  }
  if (evidence.dailyBackupRetention !== DAILY_BACKUP_RETENTION) {
    issues.push(
      `internal-test backup requires a same-location daily schedule with retention ${DAILY_BACKUP_RETENTION}; SHA-gated C5 source exists, apply needs a fresh exact-SHA packet.`
    );
  }
  if (!Number.isInteger(evidence.backupCount)) {
    issues.push(
      'internal-test backup snapshot has no backup list; settings alone do not show that a backup exists. Add the output of `gcloud firestore backups list` as "backups".'
    );
  } else if (evidence.latestReadyBackupAt === undefined) {
    issues.push(
      'internal-test backup found no READY backup of the (default) database.'
    );
  } else {
    const ageMs = Date.parse(nowUtc) - Date.parse(evidence.latestReadyBackupAt);
    if (!(ageMs >= 0)) {
      issues.push(
        `internal-test backup time ${evidence.latestReadyBackupAt} is after the inspection clock ${nowUtc}.`
      );
    } else if (ageMs > BACKUP_MAX_AGE_HOURS * 60 * 60 * 1000) {
      issues.push(
        `internal-test backup newest READY backup is from ${evidence.latestReadyBackupAt}, older than ${BACKUP_MAX_AGE_HOURS} hours; a daily backup was missed.`
      );
    }
  }
  return { ok: issues.length === 0, issues };
}

export function assertInternalTestRestorePacket(packet, headSha, nowUtc) {
  const sha = String(packet?.sha ?? '').trim();
  const projectId = String(packet?.projectId ?? '').trim();
  const destinationDatabase = String(packet?.destinationDatabase ?? '').trim();
  const snapshotTime = String(packet?.snapshotTime ?? '').trim();
  const operator = String(packet?.operator ?? '').trim();
  const approver = String(packet?.approver ?? '').trim();
  const expectedSha = String(headSha ?? '').trim();

  if (expectedSha === '' || !/^[a-f0-9]{40}$/.test(expectedSha)) {
    throw new Error(
      'internal-test restore plan requires the current 40-char HEAD SHA.'
    );
  }
  if (sha !== expectedSha) {
    throw new Error(
      'internal-test restore packet SHA is not this HEAD; earlier packets are not reusable.'
    );
  }
  if (projectId === FORBIDDEN_STAGING_PROJECT) {
    throw new Error(
      isolatedC1ProjectIdError(projectId, 'internal-test restore')
    );
  }
  if (!isIsolatedC1ProjectId(projectId)) {
    throw new Error(
      isolatedC1ProjectIdError(projectId, 'internal-test restore')
    );
  }
  if (
    destinationDatabase === '(default)' ||
    destinationDatabase === 'default'
  ) {
    throw new Error(
      'internal-test restore refuses in-place clone onto (default); C0 requires a new database.'
    );
  }
  if (!DESTINATION_PATTERN.test(destinationDatabase)) {
    throw new Error(
      'internal-test restore requires a new Firestore database id `[a-z][a-z0-9-]{2,61}[a-z0-9]`.'
    );
  }
  if (snapshotTime === '' || operator === '' || approver === '') {
    throw new Error(
      'internal-test restore packet must name snapshotTime, operator, and approver.'
    );
  }
  if (
    !WHOLE_MINUTE_UTC.test(snapshotTime) ||
    !isUtcIsoTimestamp(snapshotTime)
  ) {
    throw new Error(
      'internal-test restore snapshotTime must be a whole-minute UTC timestamp such as 2026-09-14T00:00:00Z.'
    );
  }
  if (nowUtc !== undefined) {
    if (!isUtcIsoTimestamp(nowUtc)) {
      throw new Error('internal-test restore plan needs a parseable clock.');
    }
    const nowMs = Date.parse(nowUtc);
    const snapshotMs = Date.parse(snapshotTime);
    if (snapshotMs > nowMs || snapshotMs < nowMs - PITR_WINDOW_MS) {
      throw new Error(
        'internal-test restore snapshotTime must be within the last seven days (PITR window).'
      );
    }
  }
  return {
    sha,
    projectId,
    destinationDatabase,
    snapshotTime,
    operator,
    approver
  };
}

export function planInternalTestRestore(packet, headSha, nowUtc) {
  const authorized = assertInternalTestRestorePacket(packet, headSha, nowUtc);
  return {
    execute: false,
    projectId: authorized.projectId,
    destinationDatabase: authorized.destinationDatabase,
    cloneCommand: [
      'gcloud',
      'firestore',
      'databases',
      'clone',
      // Official syntax names the source by resource path; the positional
      // '(default)' form the helper used to print is not accepted.
      `--source-database='projects/${authorized.projectId}/databases/(default)'`,
      `--destination-database=${authorized.destinationDatabase}`,
      `--snapshot-time=${authorized.snapshotTime}`,
      `--project=${authorized.projectId}`
    ].join(' '),
    note: 'Clone to a new database only. Do not in-place restore. Do not target beauessence-clinic-staging or production.'
  };
}

export function restorePacketFromEnv(env = process.env) {
  return {
    sha: env['INTERNAL_TEST_RESTORE_SHA'],
    projectId: env['INTERNAL_TEST_RESTORE_PROJECT'],
    destinationDatabase: env['INTERNAL_TEST_RESTORE_DESTINATION_DATABASE'],
    snapshotTime: env['INTERNAL_TEST_RESTORE_SNAPSHOT_TIME'],
    operator: env['INTERNAL_TEST_RESTORE_OPERATOR'],
    approver: env['INTERNAL_TEST_RESTORE_APPROVER']
  };
}

export const INSPECT_USAGE =
  'Usage: pnpm inspect:internal-test-backup -- commands <project>\nThen: pnpm inspect:internal-test-backup -- inspect <snapshot.json>\nOr: set INTERNAL_TEST_RESTORE_{SHA,PROJECT,DESTINATION_DATABASE,SNAPSHOT_TIME,OPERATOR,APPROVER} then pnpm inspect:internal-test-backup -- plan <40-char-HEAD-sha>\nDoes not apply Terraform, clone, or restore. Live/staging/production are refused.\n';

export function runInternalTestBackupCli({
  argv,
  env,
  stdout,
  stderr,
  readFile,
  now = () => new Date().toISOString()
}) {
  const reader = readFile ?? ((path) => readFileSync(path, 'utf8'));
  const args = argv.filter((argument) => argument !== '--');
  const [mode, operand] = args;
  if (mode !== 'commands' && mode !== 'inspect' && mode !== 'plan') {
    stderr.write(INSPECT_USAGE);
    return 2;
  }
  try {
    if (mode === 'commands') {
      stdout.write(
        `${internalTestBackupCollectCommands(operand).join('\n')}\n`
      );
      return 0;
    }
    if (mode === 'inspect') {
      if (typeof operand !== 'string' || operand === '') {
        stderr.write(INSPECT_USAGE);
        return 2;
      }
      const snapshot = JSON.parse(reader(operand));
      const evidence = assembleInternalTestBackupEvidence(snapshot);
      const result = evaluateInternalTestBackup(evidence, now());
      stdout.write(
        `${JSON.stringify({ execute: false, evidence, result }, null, 2)}\n`
      );
      return result.ok ? 0 : 1;
    }
    const headSha = args.find((argument) => /^[a-f0-9]{40}$/.test(argument));
    if (headSha === undefined) {
      stderr.write(INSPECT_USAGE);
      return 2;
    }
    const plan = planInternalTestRestore(
      restorePacketFromEnv(env),
      headSha,
      now()
    );
    stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr.write(`${message}\n`);
    return 2;
  }
}

if (isDirectRun(import.meta.url)) {
  process.exitCode = runInternalTestBackupCli({
    argv: process.argv.slice(2),
    env: process.env,
    stdout: process.stdout,
    stderr: process.stderr
  });
}
