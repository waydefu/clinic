import { createHash } from 'node:crypto';
import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

import { FieldPath, Timestamp } from 'firebase-admin/firestore';

import { isUtcIsoTimestamp } from '../apps/web/public/vendor/domain/timestamp.js';
import { isDirectRun } from './direct-run.mjs';
import {
  PITR_WINDOW_MS,
  WHOLE_MINUTE_UTC
} from './internal-test-backup-inspect.mjs';
import { isIsolatedC1ProjectId } from './isolated-c1-project-id.mjs';
import { RECOVERY_COLLECTIONS } from './recovery-clone-verify.mjs';

// Writes the manifest that recovery-clone-verify.mjs compares a restored
// database with, by reading the source database as it was at one past minute. So
// it can still be made after an incident, as long as the source database exists
// and has point-in-time recovery on. It only reads.
//
// Limits (2026-12-28):
// - A read time older than an hour must be a whole minute, at most seven days
//   back: https://docs.cloud.google.com/firestore/native/docs/use-pitr
// - A transaction may last 270 seconds, and 60 seconds idle:
//   https://docs.cloud.google.com/firestore/quotas
// Every page is therefore a read-only transaction of its own with the same read
// time. The pages still show one moment, and no transaction gets long.

const PAGE_SIZE = 500;
const SAMPLE_SIZE = 10;
/** Ids, kind, status and times only: never a name, phone, birthday or note. */
export const SAMPLE_FIELDS = Object.freeze([
  'patientId',
  'slotId',
  'itemId',
  'bookingKind',
  'status',
  'startsAt',
  'createdAt',
  'updatedAt'
]);
const FIELDS = { appointments: SAMPLE_FIELDS, audit_events: ['occurredAt'] };
const FLAGS = ['--project', '--database', '--read-time', '--out'];
const USAGE = `Usage: ${FLAGS.map((flag) => `${flag} <value>`).join(' ')}`;

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

/** The absolute path to write, refused inside any Git checkout. */
export function outsideRepository(out) {
  const target = resolve(out);
  let folder;
  try {
    folder = realpathSync(dirname(target));
  } catch {
    throw new Error('The folder of --out does not exist.');
  }
  for (let at = folder; ; at = dirname(at)) {
    if (existsSync(join(at, '.git')))
      throw new Error('--out must be outside the repository.');
    if (at === dirname(at)) return join(folder, basename(target));
  }
}

export function parse(argv, now) {
  const values = {};
  for (let i = 0; i < argv.length; i += 2) {
    const value = argv[i + 1] ?? '';
    if (!FLAGS.includes(argv[i]) || argv[i] in values)
      throw new Error(`Unexpected argument (not shown). ${USAGE}`);
    if (value === '' || value.startsWith('--')) throw new Error(USAGE);
    values[argv[i]] = value;
  }
  if (FLAGS.some((flag) => !(flag in values))) throw new Error(USAGE);
  const readTime = values['--read-time'];
  if (!isIsolatedC1ProjectId(values['--project']))
    throw new Error('--project must be an isolated C1 project id.');
  if (!WHOLE_MINUTE_UTC.test(readTime) || !isUtcIsoTimestamp(readTime))
    throw new Error(
      '--read-time must be a whole UTC minute such as 2026-09-14T00:00:00Z.'
    );
  const age = Date.parse(now) - Date.parse(readTime);
  if (!(age >= 0 && age <= PITR_WINDOW_MS))
    throw new Error('--read-time must be within the last seven days.');
  return {
    project: values['--project'],
    database: values['--database'],
    readTime: new Date(readTime).toISOString(),
    out: outsideRepository(values['--out'])
  };
}

async function readCollection(db, name, readTime) {
  const documents = [];
  for (;;) {
    let query = db
      .collection(name)
      .orderBy(FieldPath.documentId())
      .select(...(FIELDS[name] ?? []))
      .limit(PAGE_SIZE);
    if (documents.length > 0) query = query.startAfter(documents.at(-1).id);
    const { docs } = await db.runTransaction(
      (transaction) => transaction.get(query),
      { readOnly: true, readTime }
    );
    for (const document of docs)
      documents.push({ id: document.id, data: document.data() });
    if (docs.length < PAGE_SIZE) return documents;
  }
}

/** The same ten for the same read time, spread over all the bookings. */
function sampleOf(appointments, readTime) {
  if (appointments.length < SAMPLE_SIZE)
    throw new Error(
      `The database has ${appointments.length} appointments at that time; the check needs at least ${SAMPLE_SIZE}.`
    );
  return appointments
    .map((appointment) => ({
      ...appointment,
      order: sha256(`${readTime} ${appointment.id}`)
    }))
    .sort((left, right) => (left.order < right.order ? -1 : 1))
    .slice(0, SAMPLE_SIZE)
    .map(({ id, data }) => {
      const fields = Object.fromEntries(
        SAMPLE_FIELDS.filter((field) => data[field] !== undefined).map(
          (field) => [field, data[field]]
        )
      );
      // The file holds text, so nothing else could match when it is read back.
      if (
        !('status' in fields) ||
        Object.values(fields).some((value) => typeof value !== 'string')
      )
        throw new Error('A sampled appointment is not readable.');
      return { id, fields };
    });
}

function auditEventsOf(events) {
  const listed = events.map(({ id, data }) => ({
    id,
    occurredAt: data['occurredAt']
  }));
  const unreadable = listed.filter(
    ({ occurredAt }) =>
      typeof occurredAt !== 'string' || !isUtcIsoTimestamp(occurredAt)
  ).length;
  if (unreadable > 0)
    throw new Error(`${unreadable} audit events have no readable time.`);
  return listed;
}

/** `readTime` is an ISO time; the command line allows whole minutes only. */
export async function buildRecoveryManifest(db, readTime) {
  const at = Timestamp.fromMillis(Date.parse(readTime));
  const read = {};
  for (const name of RECOVERY_COLLECTIONS)
    read[name] = await readCollection(db, name, at);
  // Every booking writes an audit event with it, so this moment is damaged. A
  // copy of the same moment would still match it.
  if (read.appointments.length > 0 && read.audit_events.length === 0)
    throw new Error(
      `The database has ${read.appointments.length} appointments but no audit events at that time; choose an earlier time.`
    );
  return {
    schemaVersion: 1,
    readTime,
    expectedCounts: Object.fromEntries(
      RECOVERY_COLLECTIONS.map((name) => [name, read[name].length])
    ),
    sampleAppointments: sampleOf(read.appointments, readTime),
    expectedAuditEvents: auditEventsOf(read.audit_events)
  };
}

/** Never overwrites: an earlier manifest may be the only record of its time. */
export function writeManifest(path, manifest) {
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  writeFileSync(path, text, { flag: 'wx', mode: 0o600 });
  return sha256(text);
}

async function main() {
  const { project, database, readTime, out } = parse(
    process.argv.slice(2),
    new Date().toISOString()
  );
  if ((process.env['FIRESTORE_EMULATOR_HOST'] ?? '').trim() !== '')
    throw new Error('Refusing to run: FIRESTORE_EMULATOR_HOST is set.');
  const { openFirestore } = await import('./firestore-database.mjs');
  // The database named on the command line, whatever the shell is set to.
  const db = openFirestore(project, { FIRESTORE_DATABASE_ID: database });
  const manifest = await buildRecoveryManifest(db, readTime);
  const manifestSha256 = writeManifest(out, manifest);
  process.stdout.write(
    `${JSON.stringify({ record: 'recovery_manifest', database: db.databaseId, readTime, counts: manifest.expectedCounts, manifestSha256 })}\n`
  );
}

if (isDirectRun(import.meta.url))
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
