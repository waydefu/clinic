import { createHash } from 'node:crypto';

import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { stepUpCounterAt, totpCode } from '@beauessence/domain/step-up.node';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { SensitiveOperationGate } from '../../apps/api/src/auth/step-up/sensitive-operation-gate.js';
import { StaffStepUpService } from '../../apps/api/src/auth/step-up/staff-step-up.service.js';
import { NOOP_STRUCTURED_LOGGER } from '../../apps/api/src/platform/runtime/structured-logger.js';
import { FakeStepUpKeys } from '../helpers/step-up-fake-keys.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

const COLLECTIONS = [
  'calendar_pilot_sessions',
  'staff_step_up_factors',
  'staff_step_up_pending',
  'staff_step_up_permits',
  'staff_step_up_attempts',
  'staff_step_up_audit'
];
const PERMIT = 'permitalphaalphaalpha';
const ACTOR = {
  actorId: 'actor_alpha',
  actorRole: 'manager',
  sessionId: 'session_alpha'
};
const START = Date.parse('2031-03-01T00:00:00.000Z');

let app: App;
let db: Firestore;
let keys: FakeStepUpKeys;
let clock: { ms: number };
let service: StaffStepUpService;
let gate: SensitiveOperationGate;

const reauthentication = { assertFresh: () => Promise.resolve() };

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `step-up-${Date.now()}`
  );
  db = getFirestore(app);
});
afterAll(async () => {
  await deleteApp(app);
});
beforeEach(async () => {
  for (const name of COLLECTIONS)
    await Promise.all(
      (await db.collection(name).listDocuments()).map((d) => d.delete())
    );
  keys = new FakeStepUpKeys();
  clock = { ms: START };
  service = new StaffStepUpService({
    db,
    mode: 'server',
    enrollmentOpen: true,
    keys,
    project: 'project-alpha-demo',
    reauthentication,
    nowUtc: () => new Date(clock.ms).toISOString(),
    logger: NOOP_STRUCTURED_LOGGER
  });
  gate = new SensitiveOperationGate('server', reauthentication, db);
  await db
    .collection('calendar_pilot_sessions')
    .doc(ACTOR.sessionId)
    .set({
      actorId: ACTOR.actorId,
      actorRole: 'manager',
      csrfHash: 'a'.repeat(64),
      createdAt: new Date(START).toISOString(),
      lastSeenAt: new Date(START).toISOString(),
      expiresAt: '2031-03-08T00:00:00.000Z',
      revokedAt: null
    });
  await db
    .collection('staff_step_up_permits')
    .doc(ACTOR.actorId)
    .set({
      permitHash: createHash('sha256').update(PERMIT).digest('hex'),
      expiresAt: new Date(START + 600_000).toISOString(),
      usedAt: null
    });
});

async function secret(): Promise<Uint8Array> {
  const factor = (
    await db.collection('staff_step_up_factors').doc(ACTOR.actorId).get()
  ).data() as {
    secretCipher: string;
  };
  return keys.decrypt(factor.secretCipher, {
    project: 'project-alpha-demo',
    purpose: 'staff_step_up_totp',
    actorId: ACTOR.actorId,
    factorVersion: 1
  });
}

async function enroll(): Promise<void> {
  await service.enrollStart(ACTOR, PERMIT, undefined);
  const pending = (
    await db.collection('staff_step_up_pending').doc(ACTOR.actorId).get()
  ).data() as {
    secretCipher: string;
  };
  const plain = await keys.decrypt(pending.secretCipher, {
    project: 'project-alpha-demo',
    purpose: 'staff_step_up_totp',
    actorId: ACTOR.actorId,
    factorVersion: 1
  });
  await service.enrollConfirm(
    ACTOR,
    PERMIT,
    totpCode(plain, stepUpCounterAt(clock.ms)),
    undefined
  );
  clock.ms += 30_000;
}

describe('staff step-up against the Firestore emulator', () => {
  it('enrolls in one transaction and then verifies a code', async () => {
    await enroll();
    const factor = (
      await db.collection('staff_step_up_factors').doc(ACTOR.actorId).get()
    ).data();
    expect(factor).toMatchObject({ status: 'active', factorVersion: 1 });
    expect(
      (await db.collection('staff_step_up_pending').doc(ACTOR.actorId).get())
        .exists
    ).toBe(false);
    expect(
      (
        await db.collection('staff_step_up_permits').doc(ACTOR.actorId).get()
      ).data()
    ).toMatchObject({
      usedAt: expect.any(String)
    });
    const status = await service.verify(
      ACTOR,
      totpCode(await secret(), stepUpCounterAt(clock.ms))
    );
    expect(status.verifiedUntil).toBe(
      new Date(clock.ms + 600_000).toISOString()
    );
    const passed = await gate.assertFresh({
      idToken: undefined,
      actorId: ACTOR.actorId,
      sessionId: ACTOR.sessionId,
      now: new Date(clock.ms).toISOString(),
      maxAgeSeconds: 600
    });
    await expect(
      db.runTransaction((transaction) => passed.confirm(transaction))
    ).resolves.toMatchObject({ reauthenticated: true, factorVersion: 1 });
  });

  it('keeps the failure count and the lock after the error is returned', async () => {
    await enroll();
    for (let i = 0; i < 5; i += 1)
      await service.verify(ACTOR, '000000').catch(() => undefined);
    const attempts = (
      await db.collection('staff_step_up_attempts').doc(ACTOR.actorId).get()
    ).data();
    expect(attempts).toMatchObject({
      lockCycle: 1,
      lockedUntilMs: clock.ms + 900_000
    });
    const audit = await db.collection('staff_step_up_audit').get();
    expect(audit.docs.map((d) => d.get('event'))).toEqual(
      expect.arrayContaining(['verify_failed', 'locked'])
    );
  });

  it('lets only one of two parallel verifications with the same code through', async () => {
    await enroll();
    await db
      .collection('calendar_pilot_sessions')
      .doc('session_two')
      .set({
        actorId: ACTOR.actorId,
        actorRole: 'manager',
        csrfHash: 'a'.repeat(64),
        createdAt: new Date(START).toISOString(),
        lastSeenAt: new Date(START).toISOString(),
        expiresAt: '2031-03-08T00:00:00.000Z',
        revokedAt: null
      });
    const code = totpCode(await secret(), stepUpCounterAt(clock.ms));
    const results = await Promise.allSettled([
      service.verify(ACTOR, code),
      service.verify({ ...ACTOR, sessionId: 'session_two' }, code)
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });
});
