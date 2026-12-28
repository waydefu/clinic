import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

import { MemoryFirestore } from '../tests/helpers/memory-firestore.ts';
import {
  ACTOR,
  PERMIT as HARNESS_PERMIT,
  makeHarness
} from '../tests/helpers/step-up-harness.ts';
import { ISOLATED_C1_PROJECT_ID } from './internal-test-c1-identity.mjs';
import {
  COMMANDS,
  createPermit,
  describeResult,
  endSessions,
  parse,
  requireProject,
  resetFactor,
  retireLoginFactor
} from './staff-step-up-admin.mjs';

const NOW = Date.parse('2031-03-01T00:00:00.000Z');
const PERMIT = 'permitalphaalphaalpha';

describe('arguments', () => {
  it('never echo an argument it does not understand', () => {
    expect(() => parse(['permit', 'permitalphaalphaalpha'])).toThrow(
      /^(?:(?!permitalphaalphaalpha).)*$/
    );
    expect(parse(['reset', '--actor', 'actor_alpha', '--apply'])).toEqual({
      command: 'reset',
      options: { actor: 'actor_alpha', apply: true }
    });
  });
});

describe('output', () => {
  it('names the project on both the dry run and the write', () => {
    const plan = 'permit for actor_alpha';
    expect(describeResult('project-alpha', { applied: false, plan })).toBe(
      'Dry run (add --apply to write): project project-alpha: permit for actor_alpha\n'
    );
    expect(describeResult('project-alpha', { applied: true, plan })).toBe(
      'Done: project project-alpha: permit for actor_alpha\n'
    );
  });
});

describe('entry', () => {
  it('runs when started through a symlink', () => {
    const dir = mkdtempSync(join(tmpdir(), 'step-up-admin-'));
    try {
      const link = join(dir, 'admin.mjs');
      symlinkSync(
        fileURLToPath(new URL('./staff-step-up-admin.mjs', import.meta.url)),
        link
      );
      // No project and no --apply: it must stop before touching anything.
      const env = { ...process.env };
      delete env['GOOGLE_CLOUD_PROJECT'];
      const result = spawnSync(process.execPath, [link], {
        env,
        encoding: 'utf8'
      });
      expect(result.status).toBe(1);
      expect(result.stderr).not.toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const OTHER_PROJECT = 'project-alpha-demo';

describe('the project it may touch', () => {
  const terminal = (typed = OTHER_PROJECT, interactive = true) => ({
    interactive,
    ask: vi.fn(async () => typed)
  });
  const named = { 'production-project': OTHER_PROJECT };
  const on = (projectId, more = {}) => ({
    GOOGLE_CLOUD_PROJECT: projectId,
    ...more
  });

  it('is the registered test project, without asking', async () => {
    for (const options of [{}, { apply: true }]) {
      const at = terminal('', false);
      await expect(
        requireProject(on(ISOLATED_C1_PROJECT_ID), options, at)
      ).resolves.toBe(ISOLATED_C1_PROJECT_ID);
      expect(at.ask).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['no project', undefined, {}],
    ['an empty project', '', {}],
    ['another project', OTHER_PROJECT, {}],
    // It has the shape of a test project, and is not the registered one.
    ['a lookalike', ISOLATED_C1_PROJECT_ID.replace(/.$/, '2'), {}],
    ['a different named project', OTHER_PROJECT, { 'production-project': 'x' }],
    ['a name left out', OTHER_PROJECT, { 'production-project': undefined }],
    [
      'the test project as another one',
      ISOLATED_C1_PROJECT_ID,
      { 'production-project': ISOLATED_C1_PROJECT_ID }
    ]
  ])('refuses %s, dry run or not', async (_name, projectId, options) => {
    for (const apply of [false, true])
      await expect(
        requireProject(on(projectId), { ...options, apply }, terminal())
      ).rejects.toThrow();
  });

  it.each(['FIRESTORE_EMULATOR_HOST', 'FIREBASE_AUTH_EMULATOR_HOST'])(
    'refuses while %s is set',
    async (name) => {
      await expect(
        requireProject(
          on(ISOLATED_C1_PROJECT_ID, { [name]: '127.0.0.1:1' }),
          {},
          terminal()
        )
      ).rejects.toThrow(name);
    }
  );

  it('reads another project once it is named, and writes only after a person types it again', async () => {
    const reading = terminal('', false);
    await expect(
      requireProject(on(OTHER_PROJECT), named, reading)
    ).resolves.toBe(OTHER_PROJECT);
    expect(reading.ask).not.toHaveBeenCalled();

    const writing = { ...named, apply: true };
    await expect(
      requireProject(on(OTHER_PROJECT), writing, terminal())
    ).resolves.toBe(OTHER_PROJECT);
    for (const typed of ['', 'project-beta-demo', `${OTHER_PROJECT} `])
      await expect(
        requireProject(on(OTHER_PROJECT), writing, terminal(typed))
      ).rejects.toThrow(/not the project id/);
    const pipe = terminal(OTHER_PROJECT, false);
    await expect(
      requireProject(on(OTHER_PROJECT), writing, pipe)
    ).rejects.toThrow(/interactive terminal/);
    expect(pipe.ask).not.toHaveBeenCalled();
  });

  // The whole program, not only the check: a dry run of `permit` reads nothing,
  // so it shows what the program let through without any connection.
  it.each([
    ['the test project', ISOLATED_C1_PROJECT_ID, [], 0, /^Dry run/],
    ['another project', OTHER_PROJECT, [], 1, /Refusing to run/],
    [
      'another project, named',
      OTHER_PROJECT,
      ['--production-project', OTHER_PROJECT],
      0,
      /^Dry run/
    ],
    [
      'a write to it from a pipe',
      OTHER_PROJECT,
      ['--production-project', OTHER_PROJECT, '--apply'],
      1,
      /interactive terminal/
    ]
  ])('as a program: %s', (_name, projectId, more, status, message) => {
    const environment = {
      ...process.env,
      GOOGLE_CLOUD_PROJECT: projectId,
      STAFF_STEP_UP_PERMIT: PERMIT
    };
    delete environment['FIRESTORE_EMULATOR_HOST'];
    delete environment['FIREBASE_AUTH_EMULATOR_HOST'];
    const result = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL('./staff-step-up-admin.mjs', import.meta.url)),
        'permit',
        '--actor',
        'actor_alpha',
        '--operator',
        'owner_alpha',
        ...more
      ],
      { env: environment, encoding: 'utf8', input: `${projectId}\n` }
    );
    expect(result.stdout + result.stderr).toMatch(message);
    expect(result.stdout + result.stderr).not.toContain(PERMIT);
    expect(result.status).toBe(status);
  });
});

describe('permit', () => {
  it('is a dry run unless --apply is given', async () => {
    const db = new MemoryFirestore();
    const result = await createPermit(db, {
      actor: 'actor_alpha',
      operator: 'owner_alpha',
      permit: PERMIT,
      now: NOW,
      apply: false
    });
    expect(result.applied).toBe(false);
    expect(db.docs.size).toBe(0);
  });

  it('stores only the hash, 10 minutes, and an audit entry without the permit', async () => {
    const db = new MemoryFirestore();
    await createPermit(db, {
      actor: 'actor_alpha',
      operator: 'owner_alpha',
      permit: PERMIT,
      now: NOW,
      apply: true
    });
    expect(db.read('staff_step_up_permits/actor_alpha')).toEqual({
      permitHash: createHash('sha256').update(PERMIT).digest('hex'),
      expiresAt: '2031-03-01T00:10:00.000Z',
      usedAt: null
    });
    expect(JSON.stringify([...db.docs.values()])).not.toContain(PERMIT);
  });

  it.each([undefined, 'short', 'has space in it aaaaaaaa'])(
    'refuses the permit %j',
    async (permit) => {
      await expect(
        createPermit(new MemoryFirestore(), {
          actor: 'actor_alpha',
          operator: 'owner_alpha',
          permit,
          now: NOW,
          apply: true
        })
      ).rejects.toThrow();
    }
  );
});

describe('reset', () => {
  const seed = () => {
    const db = new MemoryFirestore();
    db.seed('staff_step_up_factors/actor_alpha', {
      status: 'active',
      factorVersion: 1,
      secretCipher: 'sealed',
      lastCounter: 7
    });
    db.seed('staff_step_up_pending/actor_alpha', { sessionId: 'session_one' });
    db.seed('staff_step_up_attempts/actor_alpha', {
      consecutiveFailures: 3,
      lockCycle: 2,
      lockedUntilMs: NOW + 1,
      lastFailureAtMs: NOW
    });
    db.seed('calendar_pilot_sessions/session_one', {
      actorId: 'actor_alpha',
      revokedAt: null
    });
    db.seed('calendar_pilot_sessions/session_two', {
      actorId: 'actor_alpha',
      revokedAt: null
    });
    db.seed('calendar_pilot_sessions/session_beta', {
      actorId: 'actor_beta',
      revokedAt: null
    });
    return db;
  };
  const args = {
    actor: 'actor_alpha',
    operator: 'owner_alpha',
    reason: 'device_lost',
    confirmation: 'in_person',
    now: NOW
  };

  it('changes nothing without --apply', async () => {
    const db = seed();
    const before = JSON.stringify([...db.docs]);
    const result = await resetFactor(db, { ...args, apply: false });
    expect(result.applied).toBe(false);
    expect(JSON.stringify([...db.docs])).toBe(before);
  });

  it("disables the factor, bumps the version, ends that account's sessions only, clears locks, and audits", async () => {
    const db = seed();
    await resetFactor(db, { ...args, apply: true });
    expect(db.read('staff_step_up_factors/actor_alpha')).toMatchObject({
      status: 'disabled',
      factorVersion: 2,
      lastCounter: null
    });
    expect(db.read('calendar_pilot_sessions/session_one')?.revokedAt).toBe(
      '2031-03-01T00:00:00.000Z'
    );
    expect(db.read('calendar_pilot_sessions/session_two')?.revokedAt).toBe(
      '2031-03-01T00:00:00.000Z'
    );
    expect(
      db.read('calendar_pilot_sessions/session_beta')?.revokedAt
    ).toBeNull();
    expect(db.docs.has('staff_step_up_pending/actor_alpha')).toBe(false);
    expect(db.read('staff_step_up_attempts/actor_alpha')).toMatchObject({
      consecutiveFailures: 0,
      lockedUntilMs: null
    });
    expect(db.auditEvents()).toEqual([
      {
        actorId: 'actor_alpha',
        event: 'reset',
        at: '2031-03-01T00:00:00.000Z',
        factorVersion: 2,
        previousFactorVersion: 1,
        operatorId: 'owner_alpha',
        reasonCode: 'device_lost',
        confirmation: 'in_person'
      }
    ]);
  });

  it("records a self reset as such, and only for one's own account", async () => {
    const db = seed();
    await expect(
      resetFactor(db, { ...args, confirmation: 'self_reset', apply: true })
    ).rejects.toThrow(/self_reset/);
    await expect(
      resetFactor(db, { ...args, operator: 'actor_alpha', apply: true })
    ).rejects.toThrow(/self_reset/);
    await resetFactor(db, {
      ...args,
      operator: 'actor_alpha',
      confirmation: 'self_reset',
      apply: true
    });
    expect(db.auditEvents()[0]).toMatchObject({ confirmation: 'self_reset' });
  });

  it('refuses an unknown reason or an account with no authenticator', async () => {
    await expect(
      resetFactor(seed(), { ...args, reason: 'phone_call', apply: true })
    ).rejects.toThrow();
    await expect(
      resetFactor(new MemoryFirestore(), { ...args, apply: true })
    ).rejects.toThrow(/no authenticator/);
  });

  it('also takes back an enrollment permit that was opened before it', async () => {
    const h = makeHarness();
    await h.enroll();
    h.seedPermit();
    await resetFactor(h.db, {
      actor: ACTOR.actorId,
      operator: 'owner_alpha',
      reason: 'device_lost',
      confirmation: 'in_person',
      now: h.clock.ms,
      apply: true
    });
    expect(h.db.docs.has(`staff_step_up_permits/${ACTOR.actorId}`)).toBe(false);
    await expect(
      h.service.enrollStart(ACTOR, HARNESS_PERMIT, undefined)
    ).rejects.toMatchObject({ apiCode: 'AUTHORIZATION_DENIED' });
  });
});

describe('end-sessions', () => {
  const args = { actor: 'actor_alpha', operator: 'owner_alpha', now: NOW };
  const session = (actorId, revokedAt = null) => ({ actorId, revokedAt });
  const seed = () =>
    new MemoryFirestore({
      calendar_pilot_sessions: {
        session_one: session('actor_alpha'),
        session_two: session('actor_alpha'),
        session_ended: session('actor_alpha', '2031-02-01T00:00:00.000Z'),
        session_beta: session('actor_beta')
      },
      staff_step_up_factors: {
        actor_alpha: { status: 'active', factorVersion: 1 }
      }
    });

  it('only counts them without --apply', async () => {
    const db = seed();
    const before = JSON.stringify([...db.docs]);
    await expect(endSessions(db, { ...args, apply: false })).resolves.toEqual({
      applied: false,
      plan: 'end 2 session(s) of actor_alpha'
    });
    expect(JSON.stringify([...db.docs])).toBe(before);
  });

  it("ends every open session of that account, nobody else's, and audits it", async () => {
    const db = seed();
    await endSessions(db, { ...args, apply: true });
    const revokedAt = (id) =>
      db.read(`calendar_pilot_sessions/${id}`)?.revokedAt;
    expect(revokedAt('session_one')).toBe('2031-03-01T00:00:00.000Z');
    expect(revokedAt('session_two')).toBe('2031-03-01T00:00:00.000Z');
    expect(revokedAt('session_ended')).toBe('2031-02-01T00:00:00.000Z');
    expect(revokedAt('session_beta')).toBeNull();
    // The authenticator itself stays as it was.
    expect(db.read('staff_step_up_factors/actor_alpha')).toEqual({
      status: 'active',
      factorVersion: 1
    });
    expect(db.auditEvents()).toEqual([
      {
        actorId: 'actor_alpha',
        event: 'sessions_ended',
        at: '2031-03-01T00:00:00.000Z',
        factorVersion: null,
        operatorId: 'owner_alpha'
      }
    ]);
  });

  it('ends nothing when the audit entry cannot be written', async () => {
    const db = seed();
    db.failWrite = (path) => path.startsWith('staff_step_up_audit/');
    await expect(endSessions(db, { ...args, apply: true })).rejects.toThrow();
    expect(
      db.read('calendar_pilot_sessions/session_one')?.revokedAt
    ).toBeNull();
  });

  it('needs both an account and an operator', async () => {
    for (const missing of ['actor', 'operator'])
      await expect(
        endSessions(seed(), { ...args, [missing]: undefined, apply: true })
      ).rejects.toThrow(`--${missing}`);
  });
});

describe('retire-login-factor', () => {
  /** Two pages of accounts: two with a second factor, two without. */
  function accounts() {
    const totp = { enrolledFactors: [{ uid: 'factor', factorId: 'totp' }] };
    const users = [
      { uid: 'uid_one', email: 'one@example.test', multiFactor: totp },
      { uid: 'uid_two', email: 'two@example.test' },
      {
        uid: 'uid_three',
        email: 'three@example.test',
        multiFactor: { enrolledFactors: [] }
      },
      { uid: 'uid_four', email: 'four@example.test', multiFactor: totp }
    ];
    return {
      listUsers: vi.fn(async (_max, pageToken) =>
        pageToken === undefined
          ? { users: users.slice(0, 2), pageToken: 'next' }
          : { users: users.slice(2) }
      ),
      updateUser: vi.fn(async (uid) => ({ uid }))
    };
  }
  const NAMES = /uid_|@example/;

  it('only counts, over every page, without --apply', async () => {
    const auth = accounts();
    const result = await retireLoginFactor(auth, { apply: false });
    expect(result).toEqual({
      applied: false,
      plan: 'remove the Firebase second factor of 2 account(s)'
    });
    expect(auth.updateUser).not.toHaveBeenCalled();
  });

  it('removes them from those accounts only, and names nobody', async () => {
    const auth = accounts();
    const result = await retireLoginFactor(auth, { apply: true });
    const none = { multiFactor: { enrolledFactors: null } };
    expect(auth.updateUser.mock.calls).toEqual([
      ['uid_one', none],
      ['uid_four', none]
    ]);
    expect(result.applied).toBe(true);
    expect(result.plan).not.toMatch(NAMES);
  });

  it('goes on after a failure, then says how many are left without naming them', async () => {
    const auth = accounts();
    auth.updateUser.mockRejectedValueOnce(
      Object.assign(new Error('no such account one@example.test'), {
        code: 'auth/user-not-found'
      })
    );
    const failure = await retireLoginFactor(auth, { apply: true }).catch(
      (error) => error
    );
    expect(auth.updateUser).toHaveBeenCalledTimes(2);
    expect(failure.message).toMatch(/^1 of 2 .*auth\/user-not-found/);
    expect(failure.message).not.toMatch(NAMES);
  });

  it('does not call it done while Firebase still reports a factor', async () => {
    const auth = accounts();
    auth.updateUser.mockResolvedValue({
      multiFactor: { enrolledFactors: [{ uid: 'factor' }] }
    });
    await expect(retireLoginFactor(auth, { apply: true })).rejects.toThrow(
      /^2 of 2/
    );
  });
});

describe('the Google sign-in of the account', () => {
  const sessions = () => {
    const db = new MemoryFirestore();
    for (const [id, actorId] of [
      ['session_a', 'actor_alpha'],
      ['session_b', 'actor_beta']
    ])
      db.seed(`calendar_pilot_sessions/${id}`, { actorId, revokedAt: null });
    db.seed('staff_step_up_factors/actor_alpha', {
      status: 'active',
      factorVersion: 1
    });
    return db;
  };
  const input = {
    actor: 'actor_alpha',
    operator: 'actor_owner',
    reason: 'suspected_exposure',
    confirmation: 'in_person',
    now: NOW
  };
  const run = (command, db, revokeRefreshTokens, more) =>
    COMMANDS[command]({
      db: () => db,
      auth: () => ({ revokeRefreshTokens }),
      input: { ...input, ...more }
    });
  const failing = (code) =>
    vi.fn(async () => {
      throw Object.assign(new Error('names actor@example.com'), { code });
    });
  const endedAt = (db) =>
    db.read('calendar_pilot_sessions/session_a')?.revokedAt;

  it.each(['reset', 'end-sessions'])(
    '%s only says so on a dry run',
    async (command) => {
      const db = sessions();
      const revoke = vi.fn();
      const result = await run(command, db, revoke, { apply: false });
      expect(result.applied).toBe(false);
      expect(result.plan).toContain('revoke its Google sign-in');
      expect(revoke).not.toHaveBeenCalled();
      expect(endedAt(db)).toBeNull();
    }
  );

  it.each(['reset', 'end-sessions'])(
    '%s revokes it after the sessions are ended',
    async (command) => {
      const db = sessions();
      const revoke = vi.fn(async () => {
        expect(endedAt(db)).not.toBeNull();
      });
      await expect(
        run(command, db, revoke, { apply: true })
      ).resolves.toMatchObject({ applied: true });
      expect(revoke.mock.calls).toEqual([['actor_alpha']]);
    }
  );

  it('revokes it even when no session is open', async () => {
    const revoke = vi.fn(async () => {});
    await run('end-sessions', new MemoryFirestore(), revoke, { apply: true });
    expect(revoke).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['end-sessions', /Run end-sessions again\./],
    ['reset', /Do not run reset again; run end-sessions/]
  ])('%s says what is left when revoking fails', async (command, left) => {
    const db = sessions();
    const revoke = failing('auth/internal-error');
    const attempt = run(command, db, revoke, { apply: true });
    await expect(attempt).rejects.toThrow(left);
    await expect(attempt).rejects.toThrow('auth/internal-error');
    await expect(attempt).rejects.not.toThrow('example.com');
    expect(endedAt(db)).not.toBeNull();
  });

  it.each(['end-sessions', 'reset'])(
    '%s says what to do when Firebase has no such account',
    async (command) => {
      const attempt = run(command, sessions(), failing('auth/user-not-found'), {
        apply: true
      });
      await expect(attempt).rejects.toThrow('nothing is left to do');
      await expect(attempt).rejects.toThrow('do not repeat it for this one');
    }
  );
});
