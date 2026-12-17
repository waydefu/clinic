import { createHash } from 'node:crypto';

import { OPERATIONAL_ROLES } from '@beauessence/domain';
import { stepUpCounterAt, totpCode } from '@beauessence/domain/step-up.node';

import { MemoryFirestore } from './memory-firestore.js';
import { SensitiveOperationGate } from '../../apps/api/src/auth/step-up/sensitive-operation-gate.js';
import type { StepUpMode } from '../../apps/api/src/auth/step-up/step-up-config.js';
import { FakeStepUpKeys } from './step-up-fake-keys.js';
import {
  StaffStepUpService,
  type StepUpActor
} from '../../apps/api/src/auth/step-up/staff-step-up.service.js';

export const START = Date.parse('2031-03-01T00:00:00.000Z');
export const PERMIT = 'permitalphaalphaalpha';
export const PROJECT = 'project-alpha-demo';
export const MANAGER = OPERATIONAL_ROLES[0];
export const ACTOR: StepUpActor = {
  actorId: 'actor_alpha',
  actorRole: MANAGER,
  sessionId: 'session_alpha'
};

export function makeHarness(
  options: {
    mode?: StepUpMode;
    enrollmentOpen?: boolean;
    withKeys?: boolean;
    reauthentication?: (input: {
      idToken: string | undefined;
    }) => Promise<void>;
  } = {}
) {
  const db = new MemoryFirestore();
  const keys = new FakeStepUpKeys();
  const clock = { ms: START };
  const logs: unknown[] = [];
  const reauthentication = {
    assertFresh: (input: { idToken: string | undefined }) =>
      (options.reauthentication ?? (() => Promise.resolve()))(input)
  };
  const mode = options.mode ?? 'server';
  const service = new StaffStepUpService({
    db: db.asFirestore(),
    mode,
    enrollmentOpen: options.enrollmentOpen ?? true,
    keys: options.withKeys === false ? undefined : keys,
    project: PROJECT,
    reauthentication,
    nowUtc: () => new Date(clock.ms).toISOString(),
    logger: { emit: (entry) => logs.push(entry) }
  });
  const gate = new SensitiveOperationGate(
    mode,
    reauthentication,
    db.asFirestore()
  );

  const seedSession = (sessionId: string, actorId = ACTOR.actorId) =>
    db.seed(`calendar_pilot_sessions/${sessionId}`, {
      actorId,
      actorRole: MANAGER,
      csrfHash: 'a'.repeat(64),
      createdAt: new Date(START).toISOString(),
      lastSeenAt: new Date(START).toISOString(),
      expiresAt: '2031-03-08T00:00:00.000Z',
      revokedAt: null
    });
  const seedPermit = (actorId = ACTOR.actorId, permit = PERMIT) =>
    db.seed(`staff_step_up_permits/${actorId}`, {
      permitHash: createHash('sha256').update(permit).digest('hex'),
      expiresAt: new Date(START + 10 * 60_000).toISOString(),
      usedAt: null
    });
  const secretOf = async (actorId = ACTOR.actorId) => {
    const factor = db.read(`staff_step_up_factors/${actorId}`) as {
      secretCipher: string;
      factorVersion: number;
    };
    return keys.decrypt(factor.secretCipher, {
      project: PROJECT,
      purpose: 'staff_step_up_totp',
      actorId,
      factorVersion: factor.factorVersion
    });
  };
  const codeAt = async (offsetSteps = 0, actorId = ACTOR.actorId) =>
    totpCode(await secretOf(actorId), stepUpCounterAt(clock.ms) + offsetSteps);

  /** Starts enrollment (session and permit seeded) and returns the secret. */
  const startEnrollment = async () => {
    seedSession(ACTOR.sessionId);
    seedPermit();
    await service.enrollStart(ACTOR, PERMIT, 'reauth_token_alpha');
    const pending = db.read(`staff_step_up_pending/${ACTOR.actorId}`) as {
      secretCipher: string;
      factorVersion: number;
    };
    const secret = await keys.decrypt(pending.secretCipher, {
      project: PROJECT,
      purpose: 'staff_step_up_totp',
      actorId: ACTOR.actorId,
      factorVersion: pending.factorVersion
    });
    return secret;
  };
  const pendingCode = (secret: Uint8Array) =>
    totpCode(secret, stepUpCounterAt(clock.ms));

  /** Enrolls the actor end to end; the clock ends one step later. */
  const enroll = async () => {
    const secret = await startEnrollment();
    const code = pendingCode(secret);
    await service.enrollConfirm(ACTOR, PERMIT, code, 'reauth_token_alpha');
    clock.ms += 30_000;
    return { secret, enrollCode: code };
  };

  return {
    db,
    logs,
    keys,
    clock,
    service,
    gate,
    seedSession,
    seedPermit,
    secretOf,
    codeAt,
    startEnrollment,
    pendingCode,
    enroll
  };
}
