import { createHash } from 'node:crypto';

import { isDirectRun } from './direct-run.mjs';

// Owner-run script for the staff step-up code (STAFF-STEP-UP-2026-12-17):
// opens a one-time enrollment permit, or resets an authenticator. It writes to
// the database directly, which is the one allowed exception to "apps/api is the
// only writer", and only the owner runs it, face to face with the person.
// It neither creates nor reads any key, and never prints a permit, code or
// secret. Without --apply it only says what it would do.

const PERMIT_MINUTES = 10;
const ACTOR = /^[A-Za-z0-9_-]{1,128}$/;
const PERMIT = /^[A-Za-z0-9]{16,64}$/;
const REASONS = new Set([
  'device_lost',
  'device_replaced',
  'suspected_exposure'
]);
const CONFIRMATIONS = new Set(['in_person', 'self_reset']);

export function parse(argv) {
  const [command, ...rest] = argv;
  const options = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--apply') options.apply = true;
    else if (arg.startsWith('--')) options[arg.slice(2)] = rest[(i += 1)];
    else throw new Error('Unexpected argument (not shown).');
  }
  return { command, options };
}

/** Opens a permit: stores only its hash, valid 10 minutes, usable once. */
export async function createPermit(
  db,
  { actor, operator, permit, now, apply }
) {
  if (!ACTOR.test(actor ?? '')) throw new Error('--actor is required.');
  if (!ACTOR.test(operator ?? '')) throw new Error('--operator is required.');
  if (!PERMIT.test(permit ?? ''))
    throw new Error('STAFF_STEP_UP_PERMIT must be 16 to 64 letters or digits.');
  const at = new Date(now).toISOString();
  const plan = `permit for ${actor}, valid ${PERMIT_MINUTES} minutes, one use`;
  if (!apply) return { applied: false, plan };
  await db.runTransaction((transaction) => {
    transaction.set(db.collection('staff_step_up_permits').doc(actor), {
      permitHash: createHash('sha256').update(permit).digest('hex'),
      expiresAt: new Date(now + PERMIT_MINUTES * 60_000).toISOString(),
      usedAt: null
    });
    transaction.set(db.collection('staff_step_up_audit').doc(), {
      actorId: actor,
      event: 'permit_created',
      at,
      factorVersion: null,
      operatorId: operator
    });
    return Promise.resolve();
  });
  return { applied: true, plan };
}

/** Disables the authenticator, bumps its version, ends every session, clears locks and the open permit. */
export async function resetFactor(
  db,
  { actor, operator, reason, confirmation, now, apply }
) {
  if (!ACTOR.test(actor ?? '')) throw new Error('--actor is required.');
  if (!ACTOR.test(operator ?? '')) throw new Error('--operator is required.');
  if (!REASONS.has(reason ?? ''))
    throw new Error('--reason is not a known code.');
  if (!CONFIRMATIONS.has(confirmation ?? ''))
    throw new Error('--confirmation must be in_person or self_reset.');
  if ((confirmation === 'self_reset') !== (actor === operator))
    throw new Error(
      'self_reset is for resetting your own account, and only then.'
    );
  const at = new Date(now).toISOString();
  return db.runTransaction(async (transaction) => {
    const factorRef = db.collection('staff_step_up_factors').doc(actor);
    const factor = await transaction.get(factorRef);
    if (!factor.exists) throw new Error('That account has no authenticator.');
    const from = factor.data().factorVersion;
    if (!Number.isInteger(from) || from < 1)
      throw new Error('The authenticator record is not readable.');
    const sessions = await transaction.get(
      db
        .collection('calendar_pilot_sessions')
        .where('actorId', '==', actor)
        .where('revokedAt', '==', null)
    );
    const plan = `reset ${actor}: version ${from} -> ${from + 1}, end ${sessions.docs.length} session(s)`;
    if (!apply) return { applied: false, plan };
    transaction.update(factorRef, {
      status: 'disabled',
      factorVersion: from + 1,
      lastCounter: null,
      resetAt: at
    });
    transaction.delete(db.collection('staff_step_up_pending').doc(actor));
    // An unused permit from before the reset must not open the new enrollment.
    transaction.delete(db.collection('staff_step_up_permits').doc(actor));
    transaction.set(db.collection('staff_step_up_attempts').doc(actor), {
      consecutiveFailures: 0,
      lockCycle: 0,
      lockedUntilMs: null,
      lastFailureAtMs: null
    });
    for (const session of sessions.docs)
      transaction.update(session.ref, { revokedAt: at });
    transaction.set(db.collection('staff_step_up_audit').doc(), {
      actorId: actor,
      event: 'reset',
      at,
      factorVersion: from + 1,
      previousFactorVersion: from,
      operatorId: operator,
      reasonCode: reason,
      confirmation
    });
    return { applied: true, plan };
  });
}

export function describeResult(projectId, { applied, plan }) {
  return `${applied ? 'Done' : 'Dry run (add --apply to write)'}: project ${projectId}: ${plan}\n`;
}

async function main() {
  const { command, options } = parse(process.argv.slice(2));
  const { getApps, initializeApp } = await import('firebase-admin/app');
  const { getFirestore } = await import('firebase-admin/firestore');
  const projectId = process.env['GOOGLE_CLOUD_PROJECT'];
  if (projectId === undefined || projectId === '')
    throw new Error('GOOGLE_CLOUD_PROJECT is required.');
  const common = {
    actor: options['actor'],
    operator: options['operator'],
    now: Date.now(),
    apply: options.apply === true
  };
  const run = async (db) =>
    command === 'permit'
      ? createPermit(db, {
          ...common,
          permit: process.env['STAFF_STEP_UP_PERMIT']
        })
      : command === 'reset'
        ? resetFactor(db, {
            ...common,
            reason: options['reason'],
            confirmation: options['confirmation']
          })
        : Promise.reject(
            new Error('Usage: permit|reset --actor <id> --operator <id> ...')
          );
  if (getApps().length === 0) initializeApp({ projectId });
  const result = await run(getFirestore());
  process.stdout.write(describeResult(projectId, result));
}

if (isDirectRun(import.meta.url))
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
