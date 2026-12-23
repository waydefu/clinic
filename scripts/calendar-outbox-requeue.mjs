import { isDirectRun } from './direct-run.mjs';
import { isUtcIsoTimestamp } from '../apps/web/public/vendor/domain/timestamp.js';
import { ISOLATED_C1_PROJECT_ID } from './internal-test-c1-identity.mjs';

// Owner-run script for Google Calendar jobs that ended as dead letters: list
// them, or put exactly one back in the queue. The write itself is the worker's
// OutboxProcessor.requeue(). Without --apply it writes nothing. Output is one
// JSON line for the window log: ids, codes and times only, never error text,
// names or event titles.

const USAGE =
  'Usage: list | requeue --job <id> --operator <id> --reason <code> [--apply]';
const VALUE_FLAGS = ['--job', '--operator', '--reason'];
const JOB = /^[A-Za-z0-9_:-]{1,128}$/;
const OPERATOR = /^[A-Za-z0-9_-]{1,128}$/;
export const REASONS = [
  'access_restored',
  'provider_recovered',
  'data_corrected',
  'fix_deployed'
];
const STATUSES = ['pending', 'in_progress', 'completed', 'dead_letter'];

export function parse(argv) {
  const [command, ...rest] = argv;
  if (command === 'list' && rest.length === 0) return { command };
  if (command !== 'requeue') throw new Error(USAGE);
  const values = {};
  let apply = false;
  for (let i = 0; i < rest.length; i += 1) {
    const flag = rest[i];
    if (flag === '--apply') apply = true;
    else if (!VALUE_FLAGS.includes(flag))
      throw new Error(`Unexpected argument (not shown). ${USAGE}`);
    else if (flag in values) throw new Error(`${flag} may be given only once.`);
    else {
      // No id or code starts with "--": that is the next flag, not a value.
      const value = rest[(i += 1)] ?? '';
      values[flag] = value.startsWith('--') ? '' : value;
    }
  }
  if (!JOB.test(values['--job'] ?? ''))
    throw new Error('--job must be one job id.');
  if (!OPERATOR.test(values['--operator'] ?? ''))
    throw new Error('--operator must be an opaque id.');
  if (!REASONS.includes(values['--reason']))
    throw new Error(`--reason must be one of: ${REASONS.join(', ')}.`);
  return {
    command,
    apply,
    jobId: values['--job'],
    operator: values['--operator'],
    reason: values['--reason']
  };
}

/** Only the isolated C1 project, and never a report about it from an emulator. */
export function requireIsolatedProject(environment) {
  if (environment['GOOGLE_CLOUD_PROJECT'] !== ISOLATED_C1_PROJECT_ID)
    throw new Error(
      `Refusing to run: GOOGLE_CLOUD_PROJECT must be ${ISOLATED_C1_PROJECT_ID}.`
    );
  if ((environment['FIRESTORE_EMULATOR_HOST'] ?? '').trim() !== '')
    throw new Error('Refusing to run: FIRESTORE_EMULATOR_HOST is set.');
  return ISOLATED_C1_PROJECT_ID;
}

const utcOrNull = (value) =>
  typeof value === 'string' && isUtcIsoTimestamp(value) ? value : null;

/** Every current dead letter, oldest first, including unreadable ones. */
export async function listDeadLetters(db, processor) {
  const [readable, stored] = await Promise.all([
    processor.deadLetters(),
    db.collection('outbox_jobs').where('status', '==', 'dead_letter').get()
  ]);
  const jobs = new Map(readable.map((job) => [job.id, job]));
  return stored.docs
    .map((document) => {
      const job = jobs.get(document.id);
      const data = document.data();
      return {
        jobId: document.id,
        readable: job !== undefined,
        appointmentId: job?.appointmentId ?? null,
        event:
          job === undefined
            ? null
            : job.followUpSourceId === undefined
              ? 'appointment'
              : 'follow_up_reminder',
        createdAt: utcOrNull(data['createdAt']),
        lastAttemptAt: utcOrNull(data['settledAt'])
      };
    })
    .sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? ''));
}

function statusOf(snapshot) {
  if (!snapshot.exists) return 'missing';
  const status = snapshot.data()['status'];
  return STATUSES.includes(status) ? status : 'unknown';
}

/** `requeued` is true only when this call's write is in the stored job. */
export async function requeueJob(
  db,
  processor,
  { jobId, operator, reason, apply, now }
) {
  const reference = db.collection('outbox_jobs').doc(jobId);
  let jobStatus = statusOf(await reference.get());
  let requeued = apply && (await processor.requeue(jobId, operator, now));
  if (apply && !requeued) {
    // Firestore retries a commit whose answer was lost, and the retry finds the
    // job already pending. Only the stored mark tells that from a refusal.
    const stored = await reference.get();
    const job = stored.data();
    requeued =
      jobStatus === 'dead_letter' &&
      job?.['requeuedAt'] === now &&
      job['requeuedBy'] === operator;
    if (!requeued) jobStatus = statusOf(stored);
  }
  return {
    mode: apply ? 'apply' : 'dry_run',
    jobId,
    operator,
    reason,
    at: now,
    jobStatus,
    requeued,
    result: requeued
      ? 'requeued'
      : apply
        ? 'NOT requeued: the job is not a dead letter'
        : jobStatus === 'dead_letter'
          ? 'nothing written: add --apply to requeue this job'
          : 'nothing written: --apply would not requeue it either, the job is not a dead letter'
  };
}

async function main() {
  const options = parse(process.argv.slice(2));
  const projectId = requireIsolatedProject(process.env);
  const { getApps, initializeApp } = await import('firebase-admin/app');
  const { getFirestore } = await import('firebase-admin/firestore');
  const { OutboxProcessor } =
    await import('../apps/worker/dist/outbox-processor.js').catch((error) => {
      if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
      throw new Error('Build contracts, domain and worker first.', {
        cause: error
      });
    });
  if (getApps().length === 0) initializeApp({ projectId });
  const db = getFirestore();
  // Neither deadLetters() nor requeue() touches the calendar, so none is given.
  const processor = new OutboxProcessor(db, undefined);
  const outcome =
    options.command === 'list'
      ? { deadLetters: await listDeadLetters(db, processor) }
      : await requeueJob(db, processor, {
          ...options,
          now: new Date().toISOString()
        });
  process.stdout.write(
    `${JSON.stringify({ record: `calendar_outbox_${options.command}`, projectId, ...outcome })}\n`
  );
  if (outcome.mode === 'apply' && !outcome.requeued) process.exitCode = 1;
}

if (isDirectRun(import.meta.url))
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
