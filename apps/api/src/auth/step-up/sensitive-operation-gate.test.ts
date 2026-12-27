import type { Transaction } from 'firebase-admin/firestore';
import { describe, expect, it, vi } from 'vitest';

import { AuthenticationRequiredError } from '../../platform/errors/api-error.js';
import {
  assertSensitive,
  assertSensitiveServerOnly,
  stepUpRecordFields,
  type PassedSensitiveCheck
} from './sensitive-operation-gate.js';
import { PASSED_CHECK } from '../../../../../tests/helpers/passed-check.js';
import {
  ACTOR,
  makeHarness
} from '../../../../../tests/helpers/step-up-harness.js';

const input = (h: ReturnType<typeof makeHarness>, extra: object = {}) => ({
  idToken: undefined,
  actorId: ACTOR.actorId,
  sessionId: ACTOR.sessionId,
  now: new Date(h.clock.ms).toISOString(),
  maxAgeSeconds: 600,
  ...extra
});
const refusal = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (error) {
    return (error as { apiCode?: string }).apiCode;
  }
  return 'PASSED';
};

/** Confirms a passed check the way an operation does: inside a transaction. */
const confirmed = (
  h: ReturnType<typeof makeHarness>,
  passed: PassedSensitiveCheck
) =>
  h.db
    .asFirestore()
    .runTransaction((transaction) => passed.confirm(transaction));

async function verified() {
  const h = makeHarness();
  await h.enroll();
  await h.service.verify(ACTOR, await h.codeAt());
  return h;
}

describe('SensitiveOperationGate in server mode', () => {
  it('refuses a session that has not entered a code', async () => {
    const h = makeHarness();
    await h.enroll();
    expect(await refusal(h.gate.assertFresh(input(h)))).toBe(
      'STEP_UP_REQUIRED'
    );
    expect(await refusal(h.gate.assertServerStepUp(input(h)))).toBe(
      'STEP_UP_REQUIRED'
    );
  });

  it('says not enrolled for an account with no authenticator', async () => {
    const h = makeHarness();
    h.seedSession(ACTOR.sessionId);
    expect(await refusal(h.gate.assertFresh(input(h)))).toBe(
      'STEP_UP_NOT_ENROLLED'
    );
  });

  it('refuses without a session id', async () => {
    const h = await verified();
    expect(
      await refusal(h.gate.assertFresh(input(h, { sessionId: undefined })))
    ).toBe('STEP_UP_REQUIRED');
  });

  it('returns the receipt while the verification lives and refuses at the 600 second mark', async () => {
    const h = await verified();
    const session = h.db.read(
      `calendar_pilot_sessions/${ACTOR.sessionId}`
    ) as Record<string, string>;
    const passed = await h.gate.assertFresh(input(h));
    expect(passed.reauthenticated).toBe(true);
    await expect(confirmed(h, passed)).resolves.toEqual({
      reauthenticated: true,
      stepUpId: session['stepUpId'],
      factorVersion: 1
    });
    const end = Date.parse(session['stepUpExpiresAt']!);
    h.clock.ms = end - 1;
    await expect(h.gate.assertFresh(input(h))).resolves.toBeDefined();
    h.clock.ms = end;
    expect(await refusal(h.gate.assertFresh(input(h)))).toBe(
      'STEP_UP_REQUIRED'
    );
    expect(await refusal(h.gate.assertServerStepUp(input(h)))).toBe(
      'STEP_UP_REQUIRED'
    );
  });

  it('refuses after sign-out (session revoked)', async () => {
    const h = await verified();
    h.db.seed(`calendar_pilot_sessions/${ACTOR.sessionId}`, {
      ...(h.db.read(`calendar_pilot_sessions/${ACTOR.sessionId}`) as object),
      revokedAt: new Date(h.clock.ms).toISOString()
    });
    // Still an ended session (401) for the operations that answer 403 to a
    // refused re-login: there is no re-login in this mode.
    for (const extra of [{}, { reauthRefusal: 'denied' }])
      await expect(h.gate.assertFresh(input(h, extra))).rejects.toBeInstanceOf(
        AuthenticationRequiredError
      );
  });

  it('refuses after the user ends the verification', async () => {
    const h = await verified();
    await h.service.end(ACTOR);
    expect(await refusal(h.gate.assertFresh(input(h)))).toBe(
      'STEP_UP_REQUIRED'
    );
  });

  it('refuses after the authenticator is reset, even if the session survived', async () => {
    const h = await verified();
    const factor = h.db.read(
      `staff_step_up_factors/${ACTOR.actorId}`
    ) as object;
    h.db.seed(`staff_step_up_factors/${ACTOR.actorId}`, {
      ...factor,
      status: 'disabled',
      factorVersion: 2
    });
    expect(await refusal(h.gate.assertFresh(input(h)))).toBe(
      'STEP_UP_NOT_ENROLLED'
    );
    // Re-bound under the new version: the old verification still does not count.
    h.db.seed(`staff_step_up_factors/${ACTOR.actorId}`, {
      ...factor,
      status: 'active',
      factorVersion: 2
    });
    expect(await refusal(h.gate.assertFresh(input(h)))).toBe(
      'STEP_UP_REQUIRED'
    );
  });

  it("refuses another account's session and a corrupt session record", async () => {
    const h = await verified();
    await expect(
      h.gate.assertFresh(input(h, { actorId: 'actor_beta' }))
    ).rejects.toBeInstanceOf(AuthenticationRequiredError);
    h.db.seed(`calendar_pilot_sessions/${ACTOR.sessionId}`, {
      actorId: ACTOR.actorId
    });
    await expect(h.gate.assertFresh(input(h))).rejects.toBeInstanceOf(
      AuthenticationRequiredError
    );
  });

  it('refuses when the clock value cannot be read', async () => {
    const h = await verified();
    expect(
      await refusal(h.gate.assertFresh(input(h, { now: 'garbage' })))
    ).toBe('STEP_UP_REQUIRED');
  });

  it('asks for a new code, not a new login, when only the verification fields are damaged', async () => {
    const h = await verified();
    const session = h.db.read(`calendar_pilot_sessions/${ACTOR.sessionId}`);
    h.db.seed(`calendar_pilot_sessions/${ACTOR.sessionId}`, {
      ...session,
      stepUpId: 'x'
    });
    expect(await refusal(h.gate.assertFresh(input(h)))).toBe(
      'STEP_UP_REQUIRED'
    );
  });

  it('refuses a verification whose length is not the fixed 600 seconds', async () => {
    const h = await verified();
    const session = h.db.read(
      `calendar_pilot_sessions/${ACTOR.sessionId}`
    ) as Record<string, string>;
    h.db.seed(`calendar_pilot_sessions/${ACTOR.sessionId}`, {
      ...session,
      stepUpExpiresAt: new Date(
        Date.parse(session['stepUpVerifiedAt']!) + 3_600_000
      ).toISOString()
    });
    expect(await refusal(h.gate.assertFresh(input(h)))).toBe(
      'STEP_UP_REQUIRED'
    );
  });

  it("ignores a Firebase re-login token: it is the other mode's credential", async () => {
    const reauthentication = vi.fn(() => Promise.resolve());
    const h = makeHarness({ reauthentication });
    await h.enroll();
    expect(
      await refusal(
        h.gate.assertFresh(input(h, { idToken: 'reauth_token_alpha' }))
      )
    ).toBe('STEP_UP_REQUIRED');
    expect(reauthentication).not.toHaveBeenCalledWith(
      expect.objectContaining({ idToken: 'reauth_token_alpha' })
    );
  });
});

describe('confirming a passed check inside the transaction', () => {
  const sessionPath = `calendar_pilot_sessions/${ACTOR.sessionId}`;
  const factorPath = `staff_step_up_factors/${ACTOR.actorId}`;
  type Harness = Awaited<ReturnType<typeof verified>>;
  const change = (h: Harness, path: string, fields: object) =>
    h.db.seed(path, { ...h.db.read(path), ...fields });

  it.each<[string, (h: Harness) => unknown, string]>([
    [
      'the session was ended',
      (h) => change(h, sessionPath, { revokedAt: '2031-03-01T00:00:30.000Z' }),
      'AUTHENTICATION_REQUIRED'
    ],
    [
      'the user ended the verification',
      (h) => h.service.end(ACTOR),
      'STEP_UP_REQUIRED'
    ],
    [
      'the authenticator was reset',
      (h) => change(h, factorPath, { status: 'disabled', factorVersion: 2 }),
      'STEP_UP_NOT_ENROLLED'
    ],
    [
      'the authenticator was bound anew',
      (h) => change(h, factorPath, { factorVersion: 2 }),
      'STEP_UP_REQUIRED'
    ]
  ])('refuses with the same error as before when %s', async (_, act, code) => {
    const h = await verified();
    const passed = await h.gate.assertServerStepUp(input(h));
    await expect(confirmed(h, passed)).resolves.toBeDefined();
    await act(h);
    expect(await refusal(confirmed(h, passed))).toBe(code);
    expect(await refusal(h.gate.assertServerStepUp(input(h)))).toBe(code);
  });

  it('names the verification that is current when it confirms', async () => {
    const h = await verified();
    const passed = await h.gate.assertFresh(input(h));
    change(h, sessionPath, { stepUpId: 'synthetic_step_up_later' });
    await expect(confirmed(h, passed)).resolves.toMatchObject({
      stepUpId: 'synthetic_step_up_later'
    });
  });

  it('judges the ten minutes at the time of the request, like the check before it', async () => {
    const h = await verified();
    const passed = await h.gate.assertFresh(input(h));
    h.clock.ms += 600_000;
    await expect(confirmed(h, passed)).resolves.toMatchObject({
      reauthenticated: true
    });
    expect(await refusal(h.gate.assertFresh(input(h)))).toBe(
      'STEP_UP_REQUIRED'
    );
  });
});

describe('SensitiveOperationGate in firebase mode', () => {
  it('asks only the re-login verifier, and not for the download', async () => {
    const reauthentication = vi.fn(() => Promise.resolve());
    const h = makeHarness({ mode: 'firebase', reauthentication });
    const fresh = await h.gate.assertFresh(
      input(h, { idToken: 'reauth_token_alpha' })
    );
    expect(reauthentication).toHaveBeenCalledTimes(1);
    const unasked = await h.gate.assertServerStepUp(input(h));
    // Confirming asks nobody again and reads nothing: there is no session here.
    const transaction = {} as Transaction;
    const receipts = [
      await fresh.confirm(transaction),
      await unasked.confirm(transaction)
    ];
    expect(reauthentication).toHaveBeenCalledTimes(1);
    expect([fresh.reauthenticated, unasked.reauthenticated]).toEqual([
      true,
      false
    ]);
    expect(receipts).toEqual([
      { reauthenticated: true },
      { reauthenticated: false }
    ]);
    expect(receipts.map(stepUpRecordFields)).toEqual([{}, {}]);
  });

  it('refuses a missing re-login credential and ignores a server verification', async () => {
    const h = makeHarness({
      mode: 'firebase',
      reauthentication: () => Promise.reject(new AuthenticationRequiredError())
    });
    await h.enroll().catch(() => undefined);
    await expect(h.gate.assertFresh(input(h))).rejects.toBeInstanceOf(
      AuthenticationRequiredError
    );
  });

  it('answers 403 to a refused re-login only where the operation asked for it', async () => {
    const failing = (error: Error) =>
      makeHarness({
        mode: 'firebase',
        reauthentication: () => Promise.reject(error)
      });
    const denied = failing(new AuthenticationRequiredError());
    expect(
      await refusal(
        denied.gate.assertFresh(input(denied, { reauthRefusal: 'denied' }))
      )
    ).toBe('AUTHORIZATION_DENIED');
    // Anything else that goes wrong is not a refusal and is passed on as it is.
    const outage = failing(new Error('synthetic outage'));
    await expect(
      outage.gate.assertFresh(input(outage, { reauthRefusal: 'denied' }))
    ).rejects.toThrow('synthetic outage');
  });
});

describe('the result of a check', () => {
  const actor = { actorId: ACTOR.actorId, sessionId: ACTOR.sessionId };
  const now = '2031-03-01T00:00:00.000Z';

  it.each([
    undefined,
    { ok: true },
    'passed',
    7,
    { reauthenticated: true },
    { stepUpId: 'a'.repeat(16), factorVersion: 1 }
  ])('throws on a result no transaction could confirm (%j)', async (odd) => {
    const check = {
      assertFresh: () => Promise.resolve(odd as never),
      assertServerStepUp: () => Promise.resolve(odd as never)
    };
    await expect(
      assertSensitive(
        check,
        { idToken: undefined, now, maxAgeSeconds: 600 },
        actor
      )
    ).rejects.toThrow();
    await expect(
      assertSensitiveServerOnly(check, { now }, actor)
    ).rejects.toThrow();
  });

  it('hands on a result that can be confirmed', async () => {
    const check = {
      assertFresh: () => Promise.resolve(PASSED_CHECK),
      assertServerStepUp: () => Promise.resolve(PASSED_CHECK)
    };
    await expect(
      assertSensitive(
        check,
        { idToken: undefined, now, maxAgeSeconds: 600 },
        actor
      )
    ).resolves.toBe(PASSED_CHECK);
    await expect(
      assertSensitiveServerOnly(check, { now }, actor)
    ).resolves.toBe(PASSED_CHECK);
  });
});
