import {
  isMaintenancePaused,
  isMaintenanceWriteAllowed,
  MAINTENANCE_CONTROL_DOC_PATH
} from '@beauessence/domain/maintenance-control.node';

import { isUtcIsoTimestamp } from '../apps/web/public/vendor/domain/timestamp.js';
import { requireIsolatedProject } from './calendar-outbox-requeue.mjs';
import { isDirectRun } from './direct-run.mjs';

// Owner-run script for the one document that the API and both workers read
// before they write: show it, close it, or open it until a given time. Without
// --apply it writes nothing. It opens the database FIRESTORE_DATABASE_ID names,
// so a restored database can be closed before the services move to it. Output is
// one JSON line for the window log: states, times and counts only.
// Steps: docs/runbooks/backup-and-restore.md section 4.2.

const USAGE =
  'Usage: status | close [--apply] | open --until <UTC time> [--apply]';
/** An open control ends by itself; nobody opens it for longer than this. */
export const MAX_OPEN_DAYS = 90;
const MAX_OPEN_MS = MAX_OPEN_DAYS * 86_400_000;

export function parse(argv, now) {
  const [command, ...rest] = argv;
  if (command === 'status' && rest.length === 0) return { command };
  if (command !== 'close' && command !== 'open') throw new Error(USAGE);
  let apply = false;
  let until;
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === '--apply') apply = true;
    else if (rest[i] === '--until' && command === 'open' && until === undefined)
      until = rest[(i += 1)] ?? '';
    else throw new Error(`Unexpected argument (not shown). ${USAGE}`);
  }
  if (command === 'close') return { command, apply };
  if (until === undefined || !isUtcIsoTimestamp(until))
    throw new Error('--until must be a UTC time such as 2030-01-02T04:00:00Z.');
  const openMs = Date.parse(until) - Date.parse(now);
  if (!(openMs > 0)) throw new Error('--until must be in the future.');
  if (openMs > MAX_OPEN_MS)
    throw new Error(`--until must be within ${MAX_OPEN_DAYS} days.`);
  return { command, apply, until: new Date(until).toISOString() };
}

/**
 * `open` and `paused` are what the services see. Anything else is `blocked`:
 * the services refuse every request, staff reads included.
 */
export function describeControl(control, now) {
  const expiresAtUtc = control?.['expiresAtUtc'];
  return {
    state: isMaintenanceWriteAllowed(control, now)
      ? 'open'
      : isMaintenancePaused(control)
        ? 'paused'
        : 'blocked',
    expiresAtUtc:
      typeof expiresAtUtc === 'string' && isUtcIsoTimestamp(expiresAtUtc)
        ? expiresAtUtc
        : null
  };
}

/**
 * What may still be running after a close. A job whose lease cannot be read
 * counts as being sent, and any trace of a lease counts as held.
 */
export async function readActivity(db, now) {
  const [jobs, configuration] = await Promise.all([
    db.collection('outbox_jobs').where('status', '==', 'in_progress').get(),
    db.collection('calendar_pilot_configuration').doc('active').get()
  ]);
  const lease = configuration.data();
  return {
    outboxSending: jobs.docs.filter((job) => {
      const until = job.data()['leaseExpiresAt'];
      return !(
        typeof until === 'string' &&
        isUtcIsoTimestamp(until) &&
        Date.parse(until) <= Date.parse(now)
      );
    }).length,
    calendarSyncHeld:
      (lease?.['workerLeaseOwner'] ?? null) !== null ||
      (lease?.['workerLeaseExpiresAt'] ?? null) !== null
  };
}

export async function runMaintenanceControl(db, options, clock) {
  const now = clock();
  const reference = db.doc(MAINTENANCE_CONTROL_DOC_PATH);
  const before = describeControl((await reference.get()).data(), now);
  if (options.command === 'status')
    return { ...before, activity: await readActivity(db, now) };
  // A closed control needs a well-formed time too, or staff reads stop. The time
  // of the close, so that nothing left behind could count as an open window.
  const wanted = {
    underMaintenance: options.command === 'close',
    expiresAtUtc: options.command === 'close' ? now : options.until
  };
  if (!options.apply)
    return { mode: 'dry_run', ...before, wouldWrite: wanted, verified: false };
  await reference.set(wanted, { merge: true });
  const stored = (await reference.get()).data();
  const after = describeControl(stored, clock());
  return {
    mode: 'apply',
    ...after,
    wrote: wanted,
    verified:
      stored?.['underMaintenance'] === wanted.underMaintenance &&
      stored['expiresAtUtc'] === wanted.expiresAtUtc &&
      after.state === (options.command === 'close' ? 'paused' : 'open')
  };
}

async function main() {
  const clock = () => new Date().toISOString();
  const options = parse(process.argv.slice(2), clock());
  const projectId = requireIsolatedProject(process.env);
  const { openFirestore } = await import('./firestore-database.mjs');
  const db = openFirestore(projectId);
  const outcome = await runMaintenanceControl(db, options, clock);
  process.stdout.write(
    `${JSON.stringify({ record: `maintenance_${options.command}`, projectId, database: db.databaseId, ...outcome })}\n`
  );
  if (outcome.mode === 'apply' && !outcome.verified) process.exitCode = 1;
}

if (isDirectRun(import.meta.url))
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
