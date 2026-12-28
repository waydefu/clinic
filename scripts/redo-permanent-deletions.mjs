import { readFile } from 'node:fs/promises';

import { isDirectRun } from './direct-run.mjs';
import { ask, parse, requireProject } from './staff-step-up-admin.mjs';

// Owner-approved script of the restore runbook (OWNER-ANSWERS-2026-12-28): a
// restored backup brings back every patient deleted since. It reads which ones
// from the database of before the restore, or from a file kept outside it, and
// deletes them again in the restored one, before the clinic works on it. A
// maintainer runs it; --authorized-by names the owner or manager who said so.
// It deletes only what the records name: no option takes a patient id. Without
// --apply it only counts. It prints ids and counts, never a name or a phone.

const LOG = 'bd_retention_log';
const DELETED = 'permanent_delete';
const JOINED = 'confirm_identity';
const AUDIT = 'audit_events';
const BOOKING = 'appointment_deleted';
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const USAGE = `Usage: (--source-database <id> | --source-file <path>)
       --authorized-by <id> --operator <id> [--apply]
FIRESTORE_DATABASE_ID names the restored database, where the deletions are redone.
Outside the registered test project, also add --production-project <project id>.`;
const KEYS = {
  [DELETED]: ['patientId'],
  [JOINED]: ['patientId', 'joinedPatientId'],
  [BOOKING]: ['appointmentId', 'reasonCode']
};

/** One record, or a refusal: what cannot be read may be a deletion. */
function record(value, where) {
  const { logId, action, at } = value;
  const fields = Object.hasOwn(KEYS, action) ? KEYS[action] : undefined;
  if (
    ![logId, ...(fields ?? [undefined]).map((name) => value[name])].every(
      (id) => typeof id === 'string' && ID.test(id)
    ) ||
    typeof at !== 'string' ||
    Number.isNaN(Date.parse(at))
  )
    throw new Error(`Refusing to run: ${where} cannot be read.`);
  return {
    logId,
    action,
    at,
    ...Object.fromEntries(fields.map((name) => [name, value[name]]))
  };
}

/** The deletions and joins recorded in the database of before the restore. */
export async function readFromDatabase(source) {
  const { docs } = await source
    .collection(LOG)
    .where('action', 'in', [DELETED, JOINED])
    .get();
  const bookings = await source
    .collection(AUDIT)
    .where('action', '==', BOOKING)
    .get();
  const people = docs.map((doc) => {
    const data = doc.data();
    return record(
      {
        logId: doc.id,
        action: data.action,
        patientId: data.patientId,
        joinedPatientId: data.result?.provisionalPatientId,
        at: data.at
      },
      `the record ${doc.id}`
    );
  });
  return [
    ...people,
    ...bookings.docs.map((doc) => {
      const data = doc.data();
      return record(
        {
          logId: doc.id,
          action: BOOKING,
          appointmentId: data.resourceId,
          reasonCode: data.reasonCode,
          at: data.occurredAt
        },
        `the record ${doc.id}`
      );
    })
  ];
}

/** `{ "schemaVersion": 1, "records": [...] }`, with ids, actions and times only. */
export function readFromFile(text) {
  let stored;
  try {
    stored = JSON.parse(text);
  } catch {
    throw new Error('Refusing to run: the file is not whole JSON.');
  }
  if (stored?.schemaVersion !== 1 || !Array.isArray(stored.records))
    throw new Error('Refusing to run: the file is not a list of deletions.');
  return stored.records.map((value, index) => {
    const where = `entry ${index + 1} of the file`;
    if (
      typeof value !== 'object' ||
      value === null ||
      Object.keys(value).some(
        (key) =>
          !['logId', 'action', 'at', ...(KEYS[value.action] ?? [])].includes(
            key
          )
      )
    )
      throw new Error(`Refusing to run: ${where} cannot be read.`);
    return record(value, where);
  });
}

const latest = (times) =>
  [...times].sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1) ?? null;

/**
 * Who has to go: each person's records, with the log entry that says so. A
 * deletion names only the record that was left, so every record joined into it
 * counts too: a backup from before the join brings them back as separate people.
 * `deletedAt` is the last deletion among them.
 */
export function peopleToDelete(records) {
  const joinedInto = new Map();
  for (const { action, patientId, joinedPatientId } of records)
    if (action === JOINED)
      joinedInto.set(patientId, [
        ...(joinedInto.get(patientId) ?? []),
        joinedPatientId
      ]);
  const people = [];
  const seen = new Set();
  for (const { action, patientId, logId } of records) {
    if (action !== DELETED || seen.has(patientId)) continue;
    // A Set also visits what is added to it meanwhile.
    const ids = new Set([patientId]);
    for (const id of ids)
      for (const joined of joinedInto.get(id) ?? []) ids.add(joined);
    for (const id of ids) seen.add(id);
    const times = records
      .filter((entry) => entry.action === DELETED && ids.has(entry.patientId))
      .map(({ at }) => at);
    people.push({ redoOf: logId, deletedAt: latest(times), ids: [...ids] });
  }
  return people;
}

/**
 * One record, one transaction. A run that stopped halfway is simply run again:
 * who is gone already is passed over. A person is planned whole first, and one
 * record that is held or cannot be deleted keeps all of theirs; it does not stop
 * the other people.
 */
export async function redoDeletions(
  repository,
  records,
  { operator, authorizedBy, now, apply }
) {
  for (const [name, value] of [
    ['--operator', operator],
    ['--authorized-by', authorizedBy]
  ])
    if (!ID.test(value ?? '')) throw new Error(`${name} is required.`);
  const result = {
    recorded: records.filter(({ action }) => action === DELETED).length,
    latestRecordAt: latest(records.map(({ at }) => at)),
    patients: 0,
    alreadyGone: 0,
    layers: {},
    held: [],
    changed: [],
    failed: []
  };
  for (const { redoOf, deletedAt, ids } of peopleToDelete(records)) {
    /** Every record of the person still there, deleted or only planned. */
    const remove = async (write) => {
      const removals = [];
      const gone = new Set();
      for (const patientId of ids) {
        if (gone.has(patientId)) continue;
        const removed = await repository.redoPermanentDeletion({
          patientId,
          redoOf,
          deletedAt,
          actorRef: operator,
          authorizedByRef: authorizedBy,
          now,
          apply: write
        });
        if (removed === undefined) continue;
        for (const id of removed.deletedIds) gone.add(id);
        removals.push(removed);
      }
      return removals;
    };
    try {
      let removals = await remove(false);
      if (apply && removals.length > 0) removals = await remove(true);
      if (removals.length === 0) result.alreadyGone += 1;
      else result.patients += 1;
      for (const { layers } of removals)
        for (const [layer, count] of Object.entries(layers))
          result.layers[layer] = (result.layers[layer] ?? 0) + count;
    } catch (error) {
      listFor(result, error).push(...ids);
    }
  }
  return { applied: apply, ...result };
}

/** Where what stays is listed: on hold, in use again since, or anything else. */
const listFor = (result, error) =>
  error?.reason === 'PATIENT_LEGAL_HOLD'
    ? result.held
    : error?.code === 'CHANGED_SINCE_DELETION'
      ? result.changed
      : result.failed;

/**
 * The bookings that were deleted one at a time, after the people: one whose
 * patient is gone went with them.
 */
export async function redoBookingDeletions(
  repository,
  records,
  { operator, authorizedBy, now, apply }
) {
  const deletions = records.filter(({ action }) => action === BOOKING);
  const result = {
    recorded: deletions.length,
    bookings: 0,
    alreadyGone: 0,
    held: [],
    changed: [],
    failed: []
  };
  for (const { logId, appointmentId, reasonCode, at } of deletions)
    try {
      const there = await repository.redoAppointmentDeletion({
        appointmentId,
        redoOf: logId,
        deletedAt: at,
        reasonCode,
        actorRef: operator,
        authorizedByRef: authorizedBy,
        now,
        apply
      });
      result[there ? 'bookings' : 'alreadyGone'] += 1;
    } catch (error) {
      listFor(result, error).push(appointmentId);
    }
  return { applied: apply, ...result };
}

/** Nothing left to do; anything else needs a person before the clinic opens. */
export const isFinished = ({
  applied,
  patients = 0,
  bookings = 0,
  held,
  changed,
  failed
}) =>
  [held, changed, failed].every((list) => list.length === 0) &&
  (applied || patients + bookings === 0);

async function main() {
  const { options } = parse(['redo', ...process.argv.slice(2)]);
  const sourceId = options['source-database'];
  const file = options['source-file'];
  if ((sourceId === undefined) === (file === undefined)) throw new Error(USAGE);
  const projectId = await requireProject(process.env, options, {
    interactive: Boolean(process.stdin.isTTY && process.stderr.isTTY),
    ask
  });
  const { openFirestore } = await import('./firestore-database.mjs');
  const [
    { FirestoreBusinessRetentionRepository },
    { FirestoreBookingRepository }
  ] = await Promise.all([
    import('../apps/api/dist/firestore/business-delivery-retention.repository.js'),
    import('../apps/api/dist/firestore/booking.repository.js')
  ]).catch((error) => {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    throw new Error('Build contracts, domain and api first.', { cause: error });
  });
  const restored = openFirestore(projectId);
  let records;
  if (file === undefined) {
    const source = openFirestore(projectId, {
      FIRESTORE_DATABASE_ID: sourceId
    });
    if (source.databaseId === restored.databaseId)
      throw new Error(
        'Refusing to run: --source-database is the restored database itself.'
      );
    records = await readFromDatabase(source);
  } else records = readFromFile(await readFile(file, 'utf8'));
  const choices = {
    operator: options.operator,
    authorizedBy: options['authorized-by'],
    now: new Date().toISOString(),
    apply: options.apply === true
  };
  const people = await redoDeletions(
    new FirestoreBusinessRetentionRepository(restored),
    records,
    choices
  );
  const singleBookings = await redoBookingDeletions(
    new FirestoreBookingRepository(restored),
    records,
    choices
  );
  const finished = isFinished(people) && isFinished(singleBookings);
  process.stdout.write(
    `${JSON.stringify({ record: 'redo_permanent_deletions', projectId, databaseId: restored.databaseId, finished, ...people, singleBookings })}\n`
  );
  if (!finished) process.exitCode = 1;
}

if (isDirectRun(import.meta.url))
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
