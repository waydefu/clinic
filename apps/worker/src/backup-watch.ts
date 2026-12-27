import { v1 } from 'firebase-admin/firestore';

/**
 * Google makes the scheduled Firestore backups. A day it misses leaves no log:
 * the audit log has no backup-creation method, a Backup has no failed state,
 * and the only backup metric is the total size
 * (https://docs.cloud.google.com/firestore/docs/audit-logging,
 * https://docs.cloud.google.com/firestore/docs/reference/rest/v1/projects.locations.backups,
 * https://docs.cloud.google.com/monitoring/api/metrics_gcp_d_h, 2026-12-27).
 * So the worker looks for the backup that should be there and writes the line
 * the alert reads. It reads backup metadata only, never their content.
 */

/**
 * Backups run once a day at a different time each day, so two in a row can be
 * almost two days apart. The same limit as scripts/internal-test-backup-inspect.mjs.
 */
export const BACKUP_MAX_AGE_HOURS = 48;
const HOUR_MS = 3_600_000;
const LIST_DEADLINE_MS = 10_000;
/** A backup lives where its database does, and so does a restored database. */
const BACKUP_LOCATION = 'asia-east1';

export interface BackupSummary {
  /** `projects/{project}/databases/{database}` */
  readonly database: string;
  readonly state: string;
  readonly snapshotAtMs: number;
}

export type BackupIssue =
  /** The list was read and holds no READY backup of the last 48 hours. */
  | 'BACKUP_FAILED'
  /** The list cannot be read and nothing read earlier is still recent enough. */
  | 'BACKUP_CHECK_FAILED';

export type BackupWatch = () => Promise<BackupIssue | undefined>;

export interface BackupWatchOptions {
  readonly databaseId: string;
  readonly listBackups: () => Promise<readonly BackupSummary[]>;
  readonly nowMs?: () => number;
  readonly deadlineMs?: number;
}

async function within<T>(work: Promise<T>, deadlineMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error('Backup list timed out.')),
          deadlineMs
        );
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Asked on every drain; never throws. A good answer is kept for an hour. A bad
 * one is asked again every time, so the line repeats every minute while the
 * problem lasts and stops soon after it is gone.
 */
export function createBackupWatch(options: BackupWatchOptions): BackupWatch {
  const nowMs = options.nowMs ?? Date.now;
  let recentUntilMs = Number.NEGATIVE_INFINITY;
  let listAgainAtMs = Number.NEGATIVE_INFINITY;
  return async () => {
    let issue: BackupIssue = 'BACKUP_FAILED';
    if (nowMs() >= Math.min(listAgainAtMs, recentUntilMs)) {
      try {
        const snapshots = (
          await within(
            options.listBackups(),
            options.deadlineMs ?? LIST_DEADLINE_MS
          )
        )
          .filter(
            (backup) =>
              backup.state === 'READY' &&
              Number.isFinite(backup.snapshotAtMs) &&
              backup.database.endsWith(`/databases/${options.databaseId}`)
          )
          .map((backup) => backup.snapshotAtMs);
        recentUntilMs =
          Math.max(Number.NEGATIVE_INFINITY, ...snapshots) +
          BACKUP_MAX_AGE_HOURS * HOUR_MS;
        listAgainAtMs = nowMs() + HOUR_MS;
      } catch {
        // The reason stays out of the log: SDK messages are not ours to print.
        issue = 'BACKUP_CHECK_FAILED';
      }
    }
    return nowMs() < recentUntilMs ? undefined : issue;
  };
}

/** Needs `datastore.backups.list` (roles/datastore.backupsViewer), nothing more. */
export async function listFirestoreBackups(
  client: InstanceType<typeof v1.FirestoreAdminClient>
): Promise<readonly BackupSummary[]> {
  const project = await client.getProjectId();
  const [response] = await client.listBackups({
    parent: `projects/${project}/locations/${BACKUP_LOCATION}`
  });
  // A partial answer is not a list with nothing in it.
  if ((response.unreachable ?? []).length > 0)
    throw new Error('Backup location is unreachable.');
  return (response.backups ?? []).map((backup) => ({
    database: backup.database ?? '',
    state: String(backup.state),
    snapshotAtMs: Number(backup.snapshotTime?.seconds ?? Number.NaN) * 1000
  }));
}

export function firestoreBackupWatch(databaseId: string): BackupWatch {
  const client = new v1.FirestoreAdminClient();
  return createBackupWatch({
    databaseId,
    listBackups: () => listFirestoreBackups(client)
  });
}
