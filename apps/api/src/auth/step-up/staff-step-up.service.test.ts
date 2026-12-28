import { NotFoundException } from '@nestjs/common';
import { base32Encode } from '@beauessence/domain/step-up.node';
import { describe, expect, it, vi } from 'vitest';

import { AUTHENTICATOR_ROW_NAME } from './staff-step-up.service.js';
import { StepUpKeyUnavailableError } from './step-up-keys.js';
import {
  AuthenticationRequiredError,
  AuthorizationDeniedError,
  ConflictError,
  ServiceUnavailableError,
  StepUpError
} from '../../platform/errors/api-error.js';
import { firestoreFailure } from '../../platform/errors/firestore-failure.js';
import {
  ACTOR,
  PERMIT,
  makeHarness
} from '../../../../../tests/helpers/step-up-harness.js';

const code = (error: unknown) =>
  error instanceof StepUpError ? error.apiCode : error;
const failure = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (error) {
    return error;
  }
  return undefined;
};

describe('enrollment', () => {
  it('is closed by default and looks like a missing route', async () => {
    const h = makeHarness({ enrollmentOpen: false });
    h.seedPermit();
    await expect(
      h.service.enrollStart(ACTOR, PERMIT, undefined)
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(h.db.docs.has(`staff_step_up_pending/${ACTOR.actorId}`)).toBe(false);
  });

  it('is for manager and system_admin only', async () => {
    const h = makeHarness();
    h.seedPermit();
    await expect(
      h.service.enrollStart(
        { ...ACTOR, actorRole: 'front_desk' },
        PERMIT,
        undefined
      )
    ).rejects.toBeInstanceOf(AuthorizationDeniedError);
    await expect(
      h.service.enrollStart(
        { ...ACTOR, actorRole: 'system_admin' },
        PERMIT,
        undefined
      )
    ).resolves.toMatchObject({
      secret: expect.stringMatching(/^[A-Z2-7]{32}$/)
    });
  });

  it('names the authenticator row like the manual steps, with no internal id', async () => {
    const h = makeHarness();
    h.seedPermit();
    const started = await h.service.enrollStart(ACTOR, PERMIT, undefined);
    expect(started.otpauthUri).toBe(
      `otpauth://totp/${encodeURIComponent(AUTHENTICATOR_ROW_NAME)}?secret=${started.secret}&algorithm=SHA1&digits=6&period=30`
    );
    expect(AUTHENTICATOR_ROW_NAME).toBe('一森渼 操作確認');
    expect(started.otpauthUri).not.toContain(encodeURIComponent(ACTOR.actorId));
  });

  it('answers 503 when no key service is configured, and writes nothing', async () => {
    const h = makeHarness({ withKeys: false });
    h.seedPermit();
    await expect(
      h.service.enrollStart(ACTOR, PERMIT, undefined)
    ).rejects.toBeInstanceOf(ServiceUnavailableError);
    expect(h.db.docs.has(`staff_step_up_pending/${ACTOR.actorId}`)).toBe(false);
  });

  it('needs the one-time permit, and a permit works once', async () => {
    const h = makeHarness();
    h.seedSession(ACTOR.sessionId);
    await expect(
      h.service.enrollStart(ACTOR, PERMIT, undefined)
    ).rejects.toBeInstanceOf(AuthorizationDeniedError);
    h.seedPermit();
    await expect(
      h.service.enrollStart(ACTOR, 'permitbetabetabetabeta', undefined)
    ).rejects.toBeInstanceOf(AuthorizationDeniedError);
    await h.enroll();
    expect(h.db.read(`staff_step_up_permits/${ACTOR.actorId}`)).toMatchObject({
      usedAt: expect.any(String)
    });
    // Active already: a second start is refused whatever the permit says.
    h.seedPermit();
    await expect(
      h.service.enrollStart(ACTOR, PERMIT, undefined)
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it('does not accept a used permit again, even after a reset opens enrollment', async () => {
    const h = makeHarness();
    await h.enroll();
    const factor = h.db.read(
      `staff_step_up_factors/${ACTOR.actorId}`
    ) as object;
    h.db.seed(`staff_step_up_factors/${ACTOR.actorId}`, {
      ...factor,
      status: 'disabled',
      factorVersion: 2
    });
    await expect(
      h.service.enrollStart(ACTOR, PERMIT, undefined)
    ).rejects.toBeInstanceOf(AuthorizationDeniedError);
  });

  it('refuses an expired permit', async () => {
    const h = makeHarness();
    h.seedPermit();
    h.clock.ms += 11 * 60_000;
    await expect(
      h.service.enrollStart(ACTOR, PERMIT, undefined)
    ).rejects.toBeInstanceOf(AuthorizationDeniedError);
  });

  it('in firebase mode also needs a fresh re-login credential', async () => {
    const h = makeHarness({
      mode: 'firebase',
      reauthentication: ({ idToken }) =>
        idToken === undefined
          ? Promise.reject(new AuthenticationRequiredError())
          : Promise.resolve()
    });
    h.seedPermit();
    await expect(
      h.service.enrollStart(ACTOR, PERMIT, undefined)
    ).rejects.toBeInstanceOf(AuthenticationRequiredError);
    await expect(
      h.service.enrollStart(ACTOR, PERMIT, 'reauth_token_alpha')
    ).resolves.toBeDefined();
  });

  it('activates, revokes the other sessions, audits, and does not count as a verification', async () => {
    const h = makeHarness();
    h.seedSession('session_other');
    const { secret } = await h.enroll();
    expect(h.db.read(`staff_step_up_factors/${ACTOR.actorId}`)).toMatchObject({
      status: 'active',
      factorVersion: 1
    });
    expect(h.db.docs.has(`staff_step_up_pending/${ACTOR.actorId}`)).toBe(false);
    expect(h.db.read('calendar_pilot_sessions/session_other')).toMatchObject({
      revokedAt: expect.any(String)
    });
    expect(
      h.db.read(`calendar_pilot_sessions/${ACTOR.sessionId}`)
    ).toMatchObject({
      revokedAt: null
    });
    expect(
      h.db.read(`calendar_pilot_sessions/${ACTOR.sessionId}`)?.[
        'stepUpVerifiedAt'
      ]
    ).toBeUndefined();
    expect(h.db.auditEvents().map((event) => event['event'])).toEqual([
      'enroll_started',
      'enrolled'
    ]);
    // Nothing secret reaches the audit trail.
    const audit = JSON.stringify(h.db.auditEvents());
    expect(audit).not.toContain(base32Encode(secret));
    expect(audit).not.toContain(Buffer.from(secret).toString('base64'));
  });

  it('refuses a confirm from another session or with a wrong code, and counts the wrong code', async () => {
    const h = makeHarness();
    h.seedSession(ACTOR.sessionId);
    h.seedSession('session_other');
    h.seedPermit();
    await h.service.enrollStart(ACTOR, PERMIT, undefined);
    await expect(
      h.service.enrollConfirm(
        { ...ACTOR, sessionId: 'session_other' },
        PERMIT,
        '000000',
        undefined
      )
    ).rejects.toBeInstanceOf(ConflictError);
    const wrong = await failure(
      h.service.enrollConfirm(ACTOR, PERMIT, '000000', undefined)
    );
    expect(code(wrong)).toBe('STEP_UP_INVALID');
    expect(h.db.read(`staff_step_up_attempts/${ACTOR.actorId}`)).toMatchObject({
      consecutiveFailures: 1
    });
    expect(h.db.docs.has(`staff_step_up_factors/${ACTOR.actorId}`)).toBe(false);
  });

  it('cannot open a stored secret that was copied to another account', async () => {
    const h = makeHarness();
    await h.enroll();
    h.db.seed(
      'staff_step_up_factors/actor_beta',
      h.db.read(`staff_step_up_factors/${ACTOR.actorId}`) as Record<
        string,
        unknown
      >
    );
    h.seedSession('session_beta', 'actor_beta');
    h.clock.ms += 30_000;
    await expect(
      h.service.verify(
        {
          actorId: 'actor_beta',
          actorRole: 'manager',
          sessionId: 'session_beta'
        },
        await h.codeAt()
      )
    ).rejects.toBeInstanceOf(ServiceUnavailableError);
  });
});

describe('confirming an enrollment', () => {
  it('answers a conflict to a correct code after the window, or when the window cannot be read', async () => {
    const h = makeHarness();
    const secret = await h.startEnrollment();
    const pending = h.db.read(`staff_step_up_pending/${ACTOR.actorId}`);
    h.clock.ms += 11 * 60_000;
    await expect(
      h.service.enrollConfirm(ACTOR, PERMIT, h.pendingCode(secret), 'x')
    ).rejects.toBeInstanceOf(ConflictError);
    h.clock.ms -= 11 * 60_000;
    h.db.seed(`staff_step_up_pending/${ACTOR.actorId}`, {
      ...pending,
      expiresAt: 'not-a-time-at-all-xx'
    });
    await expect(
      h.service.enrollConfirm(ACTOR, PERMIT, h.pendingCode(secret), 'x')
    ).rejects.toBeInstanceOf(ConflictError);
    expect(h.db.docs.has(`staff_step_up_factors/${ACTOR.actorId}`)).toBe(false);
  });

  it('answers a conflict when the enrollment was already confirmed', async () => {
    const h = makeHarness();
    const secret = await h.startEnrollment();
    const pendingCode = h.pendingCode(secret);
    await h.service.enrollConfirm(ACTOR, PERMIT, pendingCode, 'x');
    await expect(
      h.service.enrollConfirm(ACTOR, PERMIT, pendingCode, 'x')
    ).rejects.toBeInstanceOf(ConflictError);
    expect(h.db.read(`staff_step_up_factors/${ACTOR.actorId}`)).toMatchObject({
      status: 'active'
    });
  });

  it('needs its own session to be live when it commits, and binds nothing otherwise', async () => {
    const h = makeHarness();
    const secret = await h.startEnrollment();
    h.db.seed(`calendar_pilot_sessions/${ACTOR.sessionId}`, {
      ...h.db.read(`calendar_pilot_sessions/${ACTOR.sessionId}`),
      revokedAt: new Date(h.clock.ms).toISOString()
    });
    await expect(
      h.service.enrollConfirm(ACTOR, PERMIT, h.pendingCode(secret), 'x')
    ).rejects.toBeInstanceOf(AuthenticationRequiredError);
    expect(h.db.docs.has(`staff_step_up_factors/${ACTOR.actorId}`)).toBe(false);
    expect(h.db.docs.has(`staff_step_up_pending/${ACTOR.actorId}`)).toBe(true);
    expect(h.db.read(`staff_step_up_permits/${ACTOR.actorId}`)).toMatchObject({
      usedAt: null
    });
  });

  it('answers locked when a lock lands while the key service is still opening the secret', async () => {
    const h = makeHarness();
    const secret = await h.startEnrollment();
    const open = h.keys.decrypt.bind(h.keys);
    h.keys.decrypt = (cipher, binding) => {
      h.db.seed(`staff_step_up_attempts/${ACTOR.actorId}`, {
        consecutiveFailures: 5,
        lockCycle: 1,
        lockedUntilMs: h.clock.ms + 15 * 60_000,
        lastFailureAtMs: h.clock.ms
      });
      return open(cipher, binding);
    };
    expect(
      code(
        await failure(
          h.service.enrollConfirm(ACTOR, PERMIT, h.pendingCode(secret), 'x')
        )
      )
    ).toBe('STEP_UP_LOCKED');
    expect(h.db.docs.has(`staff_step_up_factors/${ACTOR.actorId}`)).toBe(false);
  });
});

describe('verify', () => {
  it('refuses in firebase mode', async () => {
    const h = makeHarness({ mode: 'firebase' });
    await expect(h.service.verify(ACTOR, '123456')).rejects.toBeInstanceOf(
      ConflictError
    );
  });

  it('answers 503 without a key service, never a pass', async () => {
    const h = makeHarness({ withKeys: false });
    await expect(h.service.verify(ACTOR, '123456')).rejects.toBeInstanceOf(
      ServiceUnavailableError
    );
    expect(h.logs).toMatchObject([{ errorCode: 'STEP_UP_KEY_NOT_CONFIGURED' }]);
  });

  it('answers 503 for an unreadable authenticator record and says which in the log', async () => {
    const h = makeHarness();
    await h.enroll();
    h.db.seed(`staff_step_up_factors/${ACTOR.actorId}`, { status: 'active' });
    await expect(h.service.verify(ACTOR, '123456')).rejects.toBeInstanceOf(
      ServiceUnavailableError
    );
    expect(h.logs).toMatchObject([{ errorCode: 'STEP_UP_RECORD_UNREADABLE' }]);
  });

  it('says not enrolled before any code is looked at', async () => {
    const h = makeHarness();
    h.seedSession(ACTOR.sessionId);
    expect(code(await failure(h.service.verify(ACTOR, '123456')))).toBe(
      'STEP_UP_NOT_ENROLLED'
    );
  });

  it('records a verification that lasts exactly 600 seconds and is never extended', async () => {
    const h = makeHarness();
    await h.enroll();
    const status = await h.service.verify(ACTOR, await h.codeAt());
    const session = h.db.read(
      `calendar_pilot_sessions/${ACTOR.sessionId}`
    ) as Record<string, string>;
    expect(
      Date.parse(session['stepUpExpiresAt']!) -
        Date.parse(session['stepUpVerifiedAt']!)
    ).toBe(600_000);
    expect(session['stepUpId']).toMatch(/^[A-Za-z0-9_-]{16,}$/);
    expect(session['factorVersion']).toBe(1);
    expect(status).toEqual({
      mode: 'server',
      enrolled: true,
      verifiedUntil: session['stepUpExpiresAt']
    });
    // The same code from the same session gives the same answer, same end time.
    h.clock.ms += 5_000;
    await expect(h.service.verify(ACTOR, await h.codeAt())).resolves.toEqual(
      status
    );
    expect(
      h.db.read(`calendar_pilot_sessions/${ACTOR.sessionId}`)?.[
        'stepUpExpiresAt'
      ]
    ).toBe(session['stepUpExpiresAt']);
  });

  it('refuses the code that bound the authenticator, an older step, and a code another session already used', async () => {
    const h = makeHarness();
    const { enrollCode } = await h.enroll();
    expect(code(await failure(h.service.verify(ACTOR, enrollCode)))).toBe(
      'STEP_UP_INVALID'
    );
    h.seedSession('session_other');
    const first = await h.codeAt();
    await h.service.verify(ACTOR, first);
    expect(
      code(
        await failure(
          h.service.verify({ ...ACTOR, sessionId: 'session_other' }, first)
        )
      )
    ).toBe('STEP_UP_INVALID');
    expect(
      code(
        await failure(
          h.service.verify(
            { ...ACTOR, sessionId: 'session_other' },
            await h.codeAt(-1)
          )
        )
      )
    ).toBe('STEP_UP_INVALID');
    // Refusals of a right-but-used code are not failures.
    expect(
      h.db.read(`staff_step_up_attempts/${ACTOR.actorId}`)?.[
        'consecutiveFailures'
      ] ?? 0
    ).toBe(0);
  });

  it('locks on the fifth miss, keeps the count after the error, and refuses a correct code while locked', async () => {
    const h = makeHarness();
    await h.enroll();
    const answers: unknown[] = [];
    for (let i = 0; i < 5; i += 1)
      answers.push(code(await failure(h.service.verify(ACTOR, '000000'))));
    expect(answers).toEqual([
      'STEP_UP_INVALID',
      'STEP_UP_INVALID',
      'STEP_UP_INVALID',
      'STEP_UP_INVALID',
      'STEP_UP_LOCKED'
    ]);
    // The count and the lock survived the error that was returned.
    expect(h.db.read(`staff_step_up_attempts/${ACTOR.actorId}`)).toMatchObject({
      lockCycle: 1,
      lockedUntilMs: h.clock.ms + 15 * 60_000
    });
    // The fifth miss also ended this session.
    expect(
      h.db.read(`calendar_pilot_sessions/${ACTOR.sessionId}`)?.['revokedAt']
    ).toEqual(expect.any(String));
    h.seedSession('session_two');
    const other = { ...ACTOR, sessionId: 'session_two' };
    expect(code(await failure(h.service.verify(other, await h.codeAt())))).toBe(
      'STEP_UP_LOCKED'
    );
    h.clock.ms += 15 * 60_000;
    await expect(
      h.service.verify(other, await h.codeAt())
    ).resolves.toMatchObject({
      enrolled: true
    });
    const events = h.db.auditEvents().map((event) => event['event']);
    expect(events).toContain('locked');
    expect(events).toContain('session_revoked');
  });

  it('answers locked when a lock lands while the key service is still opening the secret', async () => {
    const h = makeHarness();
    await h.enroll();
    const correct = await h.codeAt();
    const open = h.keys.decrypt.bind(h.keys);
    h.keys.decrypt = (cipher, binding) => {
      h.db.seed(`staff_step_up_attempts/${ACTOR.actorId}`, {
        consecutiveFailures: 5,
        lockCycle: 1,
        lockedUntilMs: h.clock.ms + 15 * 60_000,
        lastFailureAtMs: h.clock.ms
      });
      return open(cipher, binding);
    };
    expect(code(await failure(h.service.verify(ACTOR, correct)))).toBe(
      'STEP_UP_LOCKED'
    );
    expect(
      h.db.read(`calendar_pilot_sessions/${ACTOR.sessionId}`)
    ).not.toHaveProperty('stepUpId');
  });

  it('says the login has ended on the miss that ends it, when the account is not locked', async () => {
    const h = makeHarness();
    await h.enroll();
    h.seedSession('session_two');
    for (let i = 0; i < 4; i += 1)
      await failure(h.service.verify(ACTOR, '000000'));
    // Passing in another session clears the account count, not this session's.
    h.clock.ms += 60_000;
    await h.service.verify(
      { ...ACTOR, sessionId: 'session_two' },
      await h.codeAt()
    );
    expect(await failure(h.service.verify(ACTOR, '000000'))).toBeInstanceOf(
      AuthenticationRequiredError
    );
    // Both the count and the end of the session outlive the refusal.
    expect(h.db.read(`staff_step_up_attempts/${ACTOR.actorId}`)).toMatchObject({
      consecutiveFailures: 1
    });
    expect(
      h.db.read(`calendar_pilot_sessions/${ACTOR.sessionId}`)?.['revokedAt']
    ).toEqual(expect.any(String));
  });

  const DAY = 24 * 60 * 60_000;
  const session = (h: ReturnType<typeof makeHarness>) =>
    h.db.read(`calendar_pilot_sessions/${ACTOR.sessionId}`);
  const missFourTimes = async () => {
    const h = makeHarness();
    await h.enroll();
    for (let i = 0; i < 4; i += 1)
      await failure(h.service.verify(ACTOR, '000000'));
    return h;
  };

  it('starts the session count over a day after the last miss', async () => {
    const h = await missFourTimes();
    h.clock.ms += DAY;
    expect(code(await failure(h.service.verify(ACTOR, '000000')))).toBe(
      'STEP_UP_INVALID'
    );
    expect(session(h)).toMatchObject({ revokedAt: null, stepUpFailures: 1 });
    // The day is counted from the latest miss.
    h.clock.ms += DAY - 1;
    await failure(h.service.verify(ACTOR, '000000'));
    expect(session(h)).toMatchObject({ revokedAt: null, stepUpFailures: 2 });
  });

  it('still ends the session on the fifth miss just under a day later', async () => {
    const h = await missFourTimes();
    h.clock.ms += DAY - 1;
    await failure(h.service.verify(ACTOR, '000000'));
    expect(session(h)).toMatchObject({
      revokedAt: expect.any(String),
      stepUpFailures: 5
    });
  });

  it('does not forget a count stored without its time', async () => {
    const h = await missFourTimes();
    const stored = { ...session(h) };
    delete stored['stepUpLastFailureAtMs'];
    h.db.seed(`calendar_pilot_sessions/${ACTOR.sessionId}`, stored);
    h.clock.ms += 2 * DAY;
    expect(await failure(h.service.verify(ACTOR, '000000'))).toBeInstanceOf(
      AuthenticationRequiredError
    );
    expect(session(h)?.['revokedAt']).toEqual(expect.any(String));
  });

  it('counts per account, so another session does not reset it', async () => {
    const h = makeHarness();
    await h.enroll();
    h.seedSession('session_two');
    for (let i = 0; i < 3; i += 1)
      await failure(h.service.verify(ACTOR, '000000'));
    await failure(
      h.service.verify({ ...ACTOR, sessionId: 'session_two' }, '000000')
    );
    await failure(
      h.service.verify({ ...ACTOR, sessionId: 'session_two' }, '000000')
    );
    expect(h.db.read(`staff_step_up_attempts/${ACTOR.actorId}`)).toMatchObject({
      lockedUntilMs: expect.any(Number)
    });
  });

  it('does not pass when the audit record cannot be written', async () => {
    const h = makeHarness();
    await h.enroll();
    h.db.failWrite = (path) => path.startsWith('staff_step_up_audit/');
    await expect(
      h.service.verify(ACTOR, await h.codeAt())
    ).rejects.toBeInstanceOf(ServiceUnavailableError);
    const session = h.db.read(`calendar_pilot_sessions/${ACTOR.sessionId}`);
    expect(session?.['stepUpVerifiedAt']).toBeUndefined();
    expect(
      h.db.read(`staff_step_up_factors/${ACTOR.actorId}`)?.['lastCounter']
    ).toBe(Math.floor((h.clock.ms - 30_000) / 30_000));
  });

  it('keeps the code, the secret and any name out of the audit trail', async () => {
    const h = makeHarness();
    await h.enroll();
    const good = await h.codeAt();
    await h.service.verify(ACTOR, good);
    await failure(h.service.verify({ ...ACTOR }, '000000'));
    for (const event of h.db.auditEvents())
      expect(Object.keys(event).sort()).toEqual(
        expect.arrayContaining(['actorId', 'at', 'event', 'factorVersion'])
      );
    const audit = JSON.stringify(h.db.auditEvents());
    expect(audit).not.toContain(good);
    expect(audit).not.toContain('000000');
  });

  it('treats a corrupt factor record as no pass', async () => {
    const h = makeHarness();
    await h.enroll();
    h.db.seed(`staff_step_up_factors/${ACTOR.actorId}`, { status: 'active' });
    await expect(h.service.verify(ACTOR, '123456')).rejects.toBeInstanceOf(
      ServiceUnavailableError
    );
  });
});

describe('a 503 from the key service or the store', () => {
  it('logs only a fixed reason code, never a value', async () => {
    const h = makeHarness();
    await h.enroll();
    const correct = await h.codeAt();
    h.keys.decrypt = () => Promise.reject(new StepUpKeyUnavailableError());
    await expect(h.service.verify(ACTOR, correct)).rejects.toBeInstanceOf(
      ServiceUnavailableError
    );
    expect(h.logs).toMatchObject([
      {
        operation: 'staff_step_up',
        result: 'error',
        errorCode: 'STEP_UP_KEY_UNAVAILABLE'
      }
    ]);
    const logged = JSON.stringify(h.logs);
    expect(logged).not.toContain(correct);
    expect(logged).not.toContain(ACTOR.sessionId);
  });

  it('tells a store failure from a key failure by that code alone', async () => {
    const h = makeHarness();
    await h.enroll();
    const correct = await h.codeAt();
    const down = Object.assign(new Error('synthetic'), { code: 14 });
    vi.spyOn(h.db, 'runTransaction').mockRejectedValue(down);
    const error: unknown = await h.service
      .verify(ACTOR, correct)
      .catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(ServiceUnavailableError);
    // The request's own line then reads as a system failure, which is alerted.
    expect(firestoreFailure(error)).toBe('UNAVAILABLE');
    expect(h.logs).toMatchObject([{ errorCode: 'STEP_UP_STORE_ERROR' }]);
    expect(JSON.stringify(h.logs)).not.toContain(correct);
  });
});

describe('end and status', () => {
  it('ends a verification at once and reports no verified time', async () => {
    const h = makeHarness();
    await h.enroll();
    await h.service.verify(ACTOR, await h.codeAt());
    await expect(h.service.end(ACTOR)).resolves.toEqual({
      mode: 'server',
      enrolled: true,
      verifiedUntil: null
    });
    expect(h.db.auditEvents().map((event) => event['event'])).toContain(
      'ended'
    );
  });

  it('reports not enrolled for a stranger', async () => {
    const h = makeHarness();
    h.seedSession(ACTOR.sessionId);
    await expect(h.service.status(ACTOR)).resolves.toEqual({
      mode: 'server',
      enrolled: false,
      verifiedUntil: null
    });
  });
});

describe('without a key service', () => {
  it('still answers status and ending, and only enrollment and verification answer 503', async () => {
    const h = makeHarness({ withKeys: false });
    h.seedSession(ACTOR.sessionId);
    await expect(h.service.status(ACTOR)).resolves.toMatchObject({
      enrolled: false
    });
    await expect(h.service.end(ACTOR)).resolves.toMatchObject({
      verifiedUntil: null
    });
    await expect(h.service.verify(ACTOR, '123456')).rejects.toBeInstanceOf(
      ServiceUnavailableError
    );
  });
});
