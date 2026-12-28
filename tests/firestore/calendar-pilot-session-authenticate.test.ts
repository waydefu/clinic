import { createHash } from 'node:crypto';

import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import type { Auth, DecodedIdToken } from 'firebase-admin/auth';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { AuthenticationRequiredError } from '../../apps/api/src/platform/errors/api-error.js';
import { CalendarPilotSessionService } from '../../apps/api/src/auth/calendar-pilot-session.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);
const projectId = LOCAL_FIREBASE_PROJECT_ID;

const MANAGER_EMAIL = 'manager@example.com';
const ACTOR_ID = 'pilot_user_001';
const NOW = '2026-09-06T08:00:00.000Z';

interface FakeAccount {
  uid: string;
  email: string;
  totp: boolean;
  disabled: boolean;
  refreshTokensRevoked: boolean;
}

/** firebase-admin rejects with a coded error; the API reads the code. */
const sdkError = (code: string) => Object.assign(new Error(code), { code });

/**
 * Deterministic in-memory Firebase Auth stand-in. No network, no real
 * accounts: cookie/id-token strings map to accounts created per test.
 */
class FakeAuth {
  private accounts = new Map<string, FakeAccount>();
  private idTokens = new Map<string, string>();
  private sessionCookies = new Map<string, string>();
  private minted = 0;
  /** The account is stopped between the cookie check and the account read. */
  public disabledSeenLate = false;
  /** After this many reads the account cannot be read. */
  public unreadableAfterReads: number | undefined;
  /** The account is stopped right after it was read this many times. */
  public disabledAfterReads: number | undefined;

  addAccount(account: FakeAccount): void {
    this.accounts.set(account.uid, account);
  }

  setDisabled(uid: string, disabled: boolean): void {
    const account = this.accounts.get(uid);
    if (account === undefined) throw new Error(`unknown account ${uid}`);
    account.disabled = disabled;
  }

  mintIdToken(uid: string): string {
    const token = `id_token_${uid}_${this.minted}`;
    this.minted += 1;
    this.idTokens.set(token, uid);
    return token;
  }

  private decodedFor(uid: string): DecodedIdToken {
    const account = this.accounts.get(uid);
    if (account === undefined) throw new Error(`unknown account ${uid}`);
    return {
      uid,
      email: account.email,
      email_verified: true,
      auth_time: Date.parse(NOW) / 1000,
      firebase: {
        sign_in_provider: 'google.com',
        sign_in_second_factor: account.totp ? 'totp' : undefined
      }
    } as unknown as DecodedIdToken;
  }

  verifyIdToken(
    idToken: string,
    checkRevoked: boolean
  ): Promise<DecodedIdToken> {
    const uid = this.idTokens.get(idToken);
    if (uid === undefined) return Promise.reject(new Error('invalid token'));
    if (
      checkRevoked &&
      this.accounts.get(uid)?.disabled === true &&
      !this.disabledSeenLate
    )
      return Promise.reject(sdkError('auth/user-disabled'));
    return Promise.resolve(this.decodedFor(uid));
  }

  verifySessionCookie(
    cookieValue: string,
    checkRevoked: boolean
  ): Promise<DecodedIdToken> {
    const uid = this.sessionCookies.get(cookieValue);
    if (uid === undefined)
      return Promise.reject(sdkError('auth/argument-error'));
    const account = this.accounts.get(uid);
    if (account === undefined)
      return Promise.reject(sdkError('auth/user-not-found'));
    // The SDK reads the account only when asked to check for revocation.
    if (checkRevoked && account.disabled && !this.disabledSeenLate)
      return Promise.reject(sdkError('auth/user-disabled'));
    if (checkRevoked && account.refreshTokensRevoked)
      return Promise.reject(sdkError('auth/session-cookie-revoked'));
    return Promise.resolve(this.decodedFor(uid));
  }

  getUser(uid: string): Promise<{ disabled: boolean }> {
    const account = this.accounts.get(uid);
    if (account === undefined)
      return Promise.reject(sdkError('auth/user-not-found'));
    if (this.unreadableAfterReads !== undefined) {
      if (this.unreadableAfterReads === 0)
        return Promise.reject(sdkError('auth/internal-error'));
      this.unreadableAfterReads -= 1;
    }
    const answer = Promise.resolve({ disabled: account.disabled });
    if (this.disabledAfterReads !== undefined) {
      this.disabledAfterReads -= 1;
      if (this.disabledAfterReads === 0) account.disabled = true;
    }
    return answer;
  }

  createSessionCookie(): Promise<string> {
    const cookie = `session_cookie_${this.minted}`;
    this.minted += 1;
    return Promise.resolve(cookie);
  }

  linkSessionCookie(cookieValue: string, uid: string): void {
    this.sessionCookies.set(cookieValue, uid);
  }

  revokeRefreshTokens(uid: string): Promise<void> {
    const account = this.accounts.get(uid);
    if (account === undefined)
      return Promise.reject(new Error(`unknown user ${uid}`));
    account.refreshTokensRevoked = true;
    return Promise.resolve();
  }

  get revoked(): boolean {
    return [...this.accounts.values()].some(
      (account) => account.refreshTokensRevoked
    );
  }
}

let app: App;
let db: Firestore;
let fake: FakeAuth;
let sessions: CalendarPilotSessionService;

const environment = {
  CALENDAR_PILOT_MANAGER_EMAILS: MANAGER_EMAIL,
  CALENDAR_PILOT_FRONT_DESK_EMAILS: ''
} as NodeJS.ProcessEnv;

function addManager(uid = ACTOR_ID): void {
  fake.addAccount({
    uid,
    email: MANAGER_EMAIL,
    totp: true,
    disabled: false,
    refreshTokensRevoked: false
  });
}

async function createSession(uid = ACTOR_ID): Promise<string> {
  const idToken = fake.mintIdToken(uid);
  const created = await sessions.create(idToken, NOW);
  fake.linkSessionCookie(created.cookieValue, uid);
  return created.cookieValue;
}

function sessionIdOf(cookieValue: string): string {
  return createHash('sha256').update(cookieValue).digest('hex');
}

beforeAll(() => {
  app = initializeApp({ projectId }, `pilot-session-${Date.now()}`);
  db = getFirestore(app);
});

afterAll(async () => {
  await deleteApp(app);
});

beforeEach(async () => {
  const documents = await db
    .collection('calendar_pilot_sessions')
    .listDocuments();
  await Promise.all(documents.map((document) => document.delete()));
  fake = new FakeAuth();
  sessions = new CalendarPilotSessionService(
    fake as unknown as Auth,
    db,
    environment
  );
  addManager();
});

describe('CAL-PILOT session integration through the real authenticate path', () => {
  it('authenticates a freshly created session', async () => {
    const cookie = await createSession();

    const authentication = await sessions.authenticate(cookie, NOW);

    expect(authentication.actorId).toBe(ACTOR_ID);
    expect(authentication.actorRole).toBe('manager');
    expect(authentication.sessionId).toBe(sessionIdOf(cookie));
  });

  it('rejects the next request after the account is suspended', async () => {
    const cookie = await createSession();
    await sessions.authenticate(cookie, NOW);

    fake.setDisabled(ACTOR_ID, true);

    await expect(sessions.authenticate(cookie, NOW)).rejects.toThrow(
      AuthenticationRequiredError
    );
  });

  it.each([false, true])(
    'does not bring its sessions back when the account is enabled again (stopped after the cookie check: %s)',
    async (seenLate) => {
      const OTHER = 'pilot_user_002';
      addManager(OTHER);
      const [used, idle] = [await createSession(), await createSession()];
      const others = await createSession(OTHER);
      fake.disabledSeenLate = seenLate;

      fake.setDisabled(ACTOR_ID, true);
      await expect(sessions.authenticate(used, NOW)).rejects.toThrow(
        AuthenticationRequiredError
      );
      fake.setDisabled(ACTOR_ID, false);

      for (const cookie of [used, idle])
        await expect(sessions.authenticate(cookie, NOW)).rejects.toThrow(
          AuthenticationRequiredError
        );
      await expect(sessions.authenticate(others, NOW)).resolves.toBeDefined();
      // Signing in again works as for anyone else.
      await expect(
        sessions.authenticate(await createSession(), NOW)
      ).resolves.toBeDefined();
    }
  );

  const sessionsOf = async (uid: string) =>
    (
      await db
        .collection('calendar_pilot_sessions')
        .where('actorId', '==', uid)
        .get()
    ).docs.map((session) => session.data()['revokedAt'] as unknown);

  // 停用以後第一個送來的，也可能是重新登入，不是原本那個分頁的請求。
  it.each([
    ['before it is checked', false, undefined],
    ['after the token is checked', true, undefined],
    ['after the account was read once', false, 1],
    ['after it was read twice, just before the sign-in is stored', false, 2]
  ])(
    'ends every session when signing in finds the account stopped %s',
    async (_name, seenLate, afterReads) => {
      const OTHER = 'pilot_user_002';
      addManager(OTHER);
      const earlier = await createSession();
      const others = await createSession(OTHER);
      const token = fake.mintIdToken(ACTOR_ID);
      if (afterReads === undefined) fake.setDisabled(ACTOR_ID, true);
      fake.disabledSeenLate = seenLate;
      fake.disabledAfterReads = afterReads;
      await expect(sessions.create(token, NOW)).rejects.toThrow(
        AuthenticationRequiredError
      );
      const ended = await sessionsOf(ACTOR_ID);
      expect(ended.length).toBeGreaterThan(0);
      expect(new Set(ended)).toEqual(new Set([NOW]));

      fake.disabledAfterReads = undefined;
      fake.setDisabled(ACTOR_ID, false);
      await expect(sessions.authenticate(earlier, NOW)).rejects.toThrow(
        AuthenticationRequiredError
      );
      await expect(sessions.authenticate(others, NOW)).resolves.toBeDefined();
    }
  );

  it('ends nobody else on a shared computer, whoever was signed in there', async () => {
    const OTHER = 'pilot_user_002';
    addManager(OTHER);
    const others = await createSession(OTHER);
    const token = fake.mintIdToken(ACTOR_ID);
    fake.setDisabled(ACTOR_ID, true);
    await expect(
      sessions.create(token, NOW, undefined, others)
    ).rejects.toThrow(AuthenticationRequiredError);
    await expect(sessions.authenticate(others, NOW)).resolves.toBeDefined();
  });

  it('does not hand out a sign-in when the account cannot be read again', async () => {
    const earlier = await createSession();
    const token = fake.mintIdToken(ACTOR_ID);
    fake.unreadableAfterReads = 2;
    const events: { result: string; errorCode: string | null }[] = [];
    await expect(
      new CalendarPilotSessionService(
        fake as unknown as Auth,
        db,
        environment,
        { emit: (event) => events.push(event) }
      ).create(token, NOW)
    ).rejects.toThrow(AuthenticationRequiredError);
    // The line says what happened: not read, not "stopped".
    expect(events.map(({ result, errorCode }) => [result, errorCode])).toEqual([
      ['error', 'AUTH_GATE_ACCOUNT_UNREAD']
    ]);
    fake.unreadableAfterReads = undefined;
    // Only the new one is ended: nothing says that the account is stopped.
    expect(
      (await sessionsOf(ACTOR_ID)).filter((at) => at === NOW)
    ).toHaveLength(1);
    await expect(sessions.authenticate(earlier, NOW)).resolves.toBeDefined();
  });

  it('refuses with the same answer when ending that sign-in fails as well', async () => {
    const token = fake.mintIdToken(ACTOR_ID);
    fake.unreadableAfterReads = 2;
    const events: { errorCode: string | null }[] = [];
    const broken = Object.create(db, {
      collection: {
        value: (name: string) => {
          const collection = db.collection(name);
          const doc = collection.doc.bind(collection);
          return Object.assign(collection, {
            doc: (id: string) =>
              Object.assign(doc(id), {
                update: () => Promise.reject(new Error(`secret ${ACTOR_ID}`))
              })
          });
        }
      }
    }) as Firestore;
    const error: unknown = await new CalendarPilotSessionService(
      fake as unknown as Auth,
      broken,
      environment,
      { emit: (event) => events.push(event) }
    )
      .create(token, NOW)
      .catch((reason: unknown) => reason);
    fake.unreadableAfterReads = undefined;
    expect(error).toBeInstanceOf(AuthenticationRequiredError);
    expect(events.map(({ errorCode }) => errorCode)).toEqual([
      'AUTH_SESSION_END_ALL_FAILED',
      'AUTH_GATE_ACCOUNT_UNREAD'
    ]);
    expect(JSON.stringify(events)).not.toContain(ACTOR_ID);
  });

  it('refuses all the same, and leaves a line, when they cannot be ended', async () => {
    const cookie = await createSession();
    const events: unknown[] = [];
    const broken = new CalendarPilotSessionService(
      fake as unknown as Auth,
      {
        collection: (name: string) => db.collection(name),
        runTransaction: () => Promise.reject(new Error(`secret ${ACTOR_ID}`))
      } as unknown as Firestore,
      environment,
      { emit: (event) => events.push(event) }
    );
    fake.setDisabled(ACTOR_ID, true);
    await expect(broken.authenticate(cookie, NOW)).rejects.toThrow(
      AuthenticationRequiredError
    );
    expect(events).toEqual([
      {
        correlationId: expect.any(String) as string,
        operation: 'calendar_session_end_all',
        result: 'error',
        errorCode: 'AUTH_SESSION_END_ALL_FAILED'
      }
    ]);
    expect(JSON.stringify(events)).not.toContain(ACTOR_ID);
  });

  it('ends the others too when the one asking was already ended', async () => {
    const [ended, open] = [await createSession(), await createSession()];
    await db
      .collection('calendar_pilot_sessions')
      .doc(sessionIdOf(ended))
      .update({ revokedAt: '2026-09-06T07:00:00.000Z' });
    fake.setDisabled(ACTOR_ID, true);
    await expect(sessions.authenticate(ended, NOW)).rejects.toThrow();
    fake.setDisabled(ACTOR_ID, false);
    await expect(sessions.authenticate(open, NOW)).rejects.toThrow(
      AuthenticationRequiredError
    );
  });

  it('keeps the time an earlier session was ended', async () => {
    const [first, second] = [await createSession(), await createSession()];
    await db
      .collection('calendar_pilot_sessions')
      .doc(sessionIdOf(second))
      .update({ revokedAt: '2026-09-06T07:00:00.000Z' });
    fake.setDisabled(ACTOR_ID, true);
    await expect(sessions.authenticate(first, NOW)).rejects.toThrow();
    const revokedAt = async (cookie: string) =>
      (
        await db
          .collection('calendar_pilot_sessions')
          .doc(sessionIdOf(cookie))
          .get()
      ).data()?.['revokedAt'] as unknown;
    expect(await revokedAt(first)).toBe(NOW);
    expect(await revokedAt(second)).toBe('2026-09-06T07:00:00.000Z');
  });

  it('keeps an untouched session active until the absolute limit', async () => {
    // No idle timeout: valid one second before the seven-day limit.
    const cookie = await createSession();

    await expect(
      sessions.authenticate(cookie, '2026-09-13T07:59:59.000Z')
    ).resolves.toBeDefined();
  });

  it('rejects an absolute-expired session', async () => {
    const cookie = await createSession();
    await db
      .collection('calendar_pilot_sessions')
      .doc(sessionIdOf(cookie))
      .update({ lastSeenAt: '2026-09-13T07:59:00.000Z' });

    await expect(
      sessions.authenticate(cookie, '2026-09-13T08:00:00.000Z')
    ).rejects.toThrow(AuthenticationRequiredError);
  });

  it('rejects after logout and revokes refresh tokens', async () => {
    const cookie = await createSession();
    await sessions.authenticate(cookie, NOW);

    await sessions.revoke(cookie, NOW);

    expect(fake.revoked).toBe(true);
    await expect(sessions.authenticate(cookie, NOW)).rejects.toThrow(
      AuthenticationRequiredError
    );
  });

  it('rejects a session record that no longer exists', async () => {
    const cookie = await createSession();
    await db
      .collection('calendar_pilot_sessions')
      .doc(sessionIdOf(cookie))
      .delete();

    await expect(sessions.authenticate(cookie, NOW)).rejects.toThrow(
      AuthenticationRequiredError
    );
  });
});
