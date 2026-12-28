import { createHash } from 'node:crypto';

import { isDirectRun } from './direct-run.mjs';
import { ISOLATED_C1_PROJECT_ID } from './internal-test-c1-identity.mjs';

// Owner-run script for the staff step-up code (STAFF-STEP-UP-2026-12-17):
// opens a one-time enrollment permit, resets an authenticator, ends an
// account's sessions, or removes the old Firebase second factors. It writes to
// the database directly, which is the one allowed exception to "apps/api is the
// only writer", and only the owner runs it, face to face with the person.
// It neither creates nor reads any key, and never prints a permit, code, secret
// or email. Without --apply it only says what it would do.

const USAGE = `Usage: permit | reset | end-sessions --actor <id> --operator <id> ...
       retire-login-factor
Add --apply to write. Outside the registered test project, also add
--production-project <project id>.`;
const EMULATORS = ['FIRESTORE_EMULATOR_HOST', 'FIREBASE_AUTH_EMULATOR_HOST'];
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

/**
 * The project to work on (OWNER-ANSWERS-2026-12-27): the registered test
 * project, or one other that --production-project repeats exactly. Writing to
 * that one also takes a person at a terminal, who types the id once more.
 */
export async function requireProject(environment, options, terminal) {
  const projectId = environment['GOOGLE_CLOUD_PROJECT'] ?? '';
  if (projectId === '') throw new Error('GOOGLE_CLOUD_PROJECT is required.');
  for (const name of EMULATORS)
    if ((environment[name] ?? '').trim() !== '')
      throw new Error(`Refusing to run: ${name} is set.`);
  const named = 'production-project' in options;
  if (projectId === ISOLATED_C1_PROJECT_ID) {
    if (named)
      throw new Error(
        'Refusing to run: GOOGLE_CLOUD_PROJECT is the test project, and --production-project is for another one.'
      );
    return projectId;
  }
  if (!named || options['production-project'] !== projectId)
    throw new Error(
      `Refusing to run: GOOGLE_CLOUD_PROJECT is not ${ISOLATED_C1_PROJECT_ID}. For another project, --production-project must repeat it exactly.`
    );
  if (options.apply === true) {
    if (!terminal.interactive)
      throw new Error(
        'Refusing to write: --apply on this project needs an interactive terminal.'
      );
    const typed = await terminal.ask(
      'This is not the test project. Type its project id to write to it: '
    );
    if (typed !== projectId)
      throw new Error('Refusing to write: that is not the project id.');
  }
  return projectId;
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

/** The account's sessions that nobody has ended yet. */
const openSessions = (db, actor) =>
  db
    .collection('calendar_pilot_sessions')
    .where('actorId', '==', actor)
    .where('revokedAt', '==', null);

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
    const sessions = await transaction.get(openSessions(db, actor));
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

/** Ends every session of one account, as part of stopping that account. */
export async function endSessions(db, { actor, operator, now, apply }) {
  if (!ACTOR.test(actor ?? '')) throw new Error('--actor is required.');
  if (!ACTOR.test(operator ?? '')) throw new Error('--operator is required.');
  const at = new Date(now).toISOString();
  return db.runTransaction(async (transaction) => {
    const sessions = await transaction.get(openSessions(db, actor));
    const plan = `end ${sessions.docs.length} session(s) of ${actor}`;
    if (!apply) return { applied: false, plan };
    for (const session of sessions.docs)
      transaction.update(session.ref, { revokedAt: at });
    transaction.set(db.collection('staff_step_up_audit').doc(), {
      actorId: actor,
      event: 'sessions_ended',
      at,
      factorVersion: null,
      operatorId: operator
    });
    return { applied: true, plan };
  });
}

/**
 * Then ends the account's Google sign-in as well, so that no session from
 * before can be used again once the account is enabled. The database part is
 * already stored and cannot be undone from here, so a failure says exactly
 * what is left to do.
 */
export async function revokeSignIn(auth, result, { actor }, retry) {
  const plan = `${result.plan}, and revoke its Google sign-in`;
  if (!result.applied) return { applied: false, plan };
  // The message may name the account; the code never does.
  const failed = await auth.revokeRefreshTokens(actor).then(
    () => undefined,
    (error) => String(error?.code ?? 'unknown')
  );
  if (failed !== undefined)
    throw new Error(
      failed === 'auth/user-not-found'
        ? `Stored in the database (${result.plan}), but Firebase has no such account. If it was deleted there, nothing is left to do. If --actor was wrong, run the command for the right id; do not repeat it for this one.`
        : `Stored in the database (${result.plan}), but the Google sign-in is not revoked (${failed}). ${retry}`
    );
  return { applied: true, plan };
}

/**
 * Removes every Firebase second factor in the project, so that signing in asks
 * for the Google account only. Prints how many accounts, never which.
 */
export async function retireLoginFactor(auth, { apply }) {
  const accounts = [];
  let pageToken;
  do {
    const page = await auth.listUsers(1000, pageToken);
    for (const { uid, multiFactor } of page.users)
      if ((multiFactor?.enrolledFactors ?? []).length > 0) accounts.push(uid);
    pageToken = page.pageToken;
  } while (pageToken);
  const plan = `remove the Firebase second factor of ${accounts.length} account(s)`;
  if (!apply) return { applied: false, plan };
  let left = 0;
  const codes = new Set();
  for (const uid of accounts)
    try {
      // null removes them all, TOTP included:
      // https://firebase.google.com/docs/reference/admin/node/firebase-admin.auth.multifactorupdatesettings
      const user = await auth.updateUser(uid, {
        multiFactor: { enrolledFactors: null }
      });
      if ((user.multiFactor?.enrolledFactors ?? []).length > 0) left += 1;
    } catch (error) {
      // The message may name the account; the code never does.
      left += 1;
      codes.add(String(error?.code ?? 'unknown'));
    }
  if (left > 0)
    throw new Error(
      `${left} of ${accounts.length} account(s) still have a second factor (${[...codes].join(', ') || 'no error'}). Run this again.`
    );
  return { applied: true, plan };
}

export function describeResult(projectId, { applied, plan }) {
  return `${applied ? 'Done' : 'Dry run (add --apply to write)'}: project ${projectId}: ${plan}\n`;
}

/** What each command does, given what it was called with. */
export const COMMANDS = {
  permit: ({ db, input }) =>
    createPermit(db(), {
      ...input,
      permit: process.env['STAFF_STEP_UP_PERMIT']
    }),
  reset: async ({ db, auth, input }) =>
    revokeSignIn(
      auth(),
      await resetFactor(db(), input),
      input,
      'Do not run reset again; run end-sessions for this account.'
    ),
  'end-sessions': async ({ db, auth, input }) =>
    revokeSignIn(
      auth(),
      await endSessions(db(), input),
      input,
      'Run end-sessions again.'
    ),
  'retire-login-factor': ({ auth, input }) => retireLoginFactor(auth(), input)
};

export async function ask(question) {
  const { createInterface } = await import('node:readline/promises');
  const prompt = createInterface({
    input: process.stdin,
    output: process.stderr
  });
  const closed = new AbortController();
  prompt.once('close', () => closed.abort());
  try {
    return await prompt.question(question, { signal: closed.signal });
  } catch {
    // Ctrl-D: nothing was typed.
    return '';
  } finally {
    prompt.close();
  }
}

async function main() {
  const { command, options } = parse(process.argv.slice(2));
  if (!Object.hasOwn(COMMANDS, command ?? '')) throw new Error(USAGE);
  const projectId = await requireProject(process.env, options, {
    interactive: Boolean(process.stdin.isTTY && process.stderr.isTTY),
    ask
  });
  const { getApps, initializeApp } = await import('firebase-admin/app');
  const { getAuth } = await import('firebase-admin/auth');
  const { openFirestore } = await import('./firestore-database.mjs');
  if (getApps().length === 0) initializeApp({ projectId });
  const result = await COMMANDS[command]({
    db: () => openFirestore(projectId),
    auth: getAuth,
    input: { ...options, now: Date.now(), apply: options.apply === true }
  });
  process.stdout.write(describeResult(projectId, result));
}

if (isDirectRun(import.meta.url))
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
