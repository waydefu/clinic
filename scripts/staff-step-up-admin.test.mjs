import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { MemoryFirestore } from '../tests/helpers/memory-firestore.ts';
import {
  ACTOR,
  PERMIT as HARNESS_PERMIT,
  makeHarness
} from '../tests/helpers/step-up-harness.ts';
import {
  createPermit,
  describeResult,
  parse,
  resetFactor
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
