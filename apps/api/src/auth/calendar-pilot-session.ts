import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual
} from 'node:crypto';

import type { Auth, DecodedIdToken } from 'firebase-admin/auth';
import type { Firestore } from 'firebase-admin/firestore';
import {
  STAFF_ABSOLUTE_SESSION_MS,
  assertUtcTimestamp,
  evaluateStaffSession,
  taipeiCalendarDateOf,
  type Role
} from '@beauessence/domain';

import type { AuthenticationContext } from './authentication-context.js';
import { readStepUpMode, type StepUpMode } from './step-up/step-up-config.js';
import { STEP_UP_COLLECTIONS } from './step-up/step-up-records.js';
import {
  CALENDAR_SESSION_GATE_ERROR,
  CALENDAR_SESSION_GATE_OPERATION,
  NOOP_CALENDAR_PILOT_SESSION_GATE_TELEMETRY,
  classifyCalendarSessionSecondFactor,
  classifyCalendarSessionRevokeCookieError,
  classifyCalendarSessionRevokeDependencyError,
  classifyCalendarSessionVerifyTokenError,
  secondFactorDenialErrorCode,
  type CalendarPilotSessionGateEvent,
  type CalendarPilotSessionGateTelemetry
} from './calendar-pilot-session-gate-telemetry.js';
import {
  AuthenticationRequiredError,
  DisabledAccountError,
  ServiceUnavailableError
} from '../platform/errors/api-error.js';
import {
  BUSINESS_DELIVERY_COLLECTIONS,
  FIRST_ELIGIBLE_USE_DOC,
  staffLoginUsageEvent,
  staffUsageCaptureGapDocumentId,
  type UsageEventClass
} from '../business-delivery/usage-events.js';

// Firebase Hosting strips incoming cookies before Cloud Run rewrites, except
// the exact name `__session`. See Hosting cache docs, "Using cookies".
export const CALENDAR_PILOT_COOKIE = '__session';
const SESSION_COOKIE_SCOPE = 'Path=/; HttpOnly; Secure; SameSite=Strict';

export function readCalendarPilotSessionCookie(
  header: string | string[] | undefined
): string | undefined {
  const raw = Array.isArray(header) ? header.join(';') : header;
  if (raw === undefined) return undefined;
  let cookie: string | undefined;
  for (const part of raw.split(';')) {
    const [name, ...value] = part.trim().split('=');
    if (name !== CALENDAR_PILOT_COOKIE) continue;
    if (cookie !== undefined) throw new AuthenticationRequiredError();
    try {
      cookie = decodeURIComponent(value.join('='));
    } catch {
      throw new AuthenticationRequiredError();
    }
    if (cookie === '') throw new AuthenticationRequiredError();
  }
  return cookie;
}

export function calendarPilotSessionSetCookie(
  cookieValue: string,
  maxAgeSeconds: number
): string {
  return (
    `${CALENDAR_PILOT_COOKIE}=${encodeURIComponent(cookieValue)}; ` +
    `Max-Age=${maxAgeSeconds}; ${SESSION_COOKIE_SCOPE}`
  );
}

export function calendarPilotSessionClearCookie(): string {
  return `${CALENDAR_PILOT_COOKIE}=; Max-Age=0; ${SESSION_COOKIE_SCOPE}`;
}

// MAINTAINER-ROLE-2026-12-15: the maintainer signs in as the existing
// `system_admin` role from its own allowlist.
export type CalendarPilotStaffRole = Extract<
  Role,
  'manager' | 'front_desk' | 'system_admin'
>;

export interface CalendarPilotSessionRecord {
  readonly actorId: string;
  readonly actorRole: CalendarPilotStaffRole;
  readonly csrfHash: string;
  readonly createdAt: string;
  readonly lastSeenAt: string;
  readonly expiresAt: string;
  readonly revokedAt: string | null;
  /**
   * The login's usage class, decided here at creation from the same
   * classification as the staff_login event (MAINTAINER-USAGE-2026-12-15).
   * Omitted when the login was unclassifiable or usage ingress is off.
   */
  readonly usageClass?: UsageEventClass;
}

/** An authenticated staff member; the role is one of the staff roles. */
export interface StaffAuthenticationContext extends AuthenticationContext {
  readonly actorRole: CalendarPilotStaffRole;
}

export interface CreatedCalendarPilotSession {
  readonly cookieName: typeof CALENDAR_PILOT_COOKIE;
  readonly cookieValue: string;
  readonly cookieMaxAgeSeconds: number;
  readonly csrfToken: string;
  readonly authentication: StaffAuthenticationContext;
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function storedSessionData(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new AuthenticationRequiredError();
  return value as Record<string, unknown>;
}

function storedCsrfHash(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/i.test(value))
    throw new AuthenticationRequiredError();
  return value;
}

/** Absent on sessions created before MAINTAINER-USAGE-2026-12-15. */
function storedUsageClass(value: unknown): UsageEventClass | undefined {
  if (value === undefined || value === 'maintenance' || value === 'runtime')
    return value;
  throw new AuthenticationRequiredError();
}

function storedSessionRecord(
  value: unknown,
  actorId: string,
  actorRole: CalendarPilotStaffRole
): CalendarPilotSessionRecord {
  const data = storedSessionData(value);
  const { createdAt, lastSeenAt, expiresAt, revokedAt } = data;
  if (
    data['actorId'] !== actorId ||
    data['actorRole'] !== actorRole ||
    typeof createdAt !== 'string' ||
    typeof lastSeenAt !== 'string' ||
    typeof expiresAt !== 'string' ||
    (revokedAt !== null && typeof revokedAt !== 'string')
  )
    throw new AuthenticationRequiredError();
  const usageClass = storedUsageClass(data['usageClass']);
  return {
    actorId,
    actorRole,
    csrfHash: storedCsrfHash(data['csrfHash']),
    createdAt,
    lastSeenAt,
    expiresAt,
    revokedAt,
    ...(usageClass === undefined ? {} : { usageClass })
  };
}

function splitAllowlist(value: string | undefined): readonly string[] {
  return (value ?? '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item !== '');
}

/** Every address with the roles its lists give it; more than one is a mistake. */
function staffRolesByEmail(
  environment: NodeJS.ProcessEnv
): ReadonlyMap<string, ReadonlySet<CalendarPilotStaffRole>> {
  const roles = new Map<string, Set<CalendarPilotStaffRole>>();
  const add = (role: CalendarPilotStaffRole, list: string | undefined) => {
    for (const email of splitAllowlist(list))
      roles.set(email, (roles.get(email) ?? new Set()).add(role));
  };
  add('manager', environment['CALENDAR_PILOT_MANAGER_EMAILS']);
  add('front_desk', environment['CALENDAR_PILOT_FRONT_DESK_EMAILS']);
  add('system_admin', environment['CALENDAR_PILOT_SYSTEM_ADMIN_EMAILS']);
  return roles;
}

/** The readiness check turns red for it; only that address is refused. */
export function hasStaffEmailOnTwoLists(
  environment: NodeJS.ProcessEnv
): boolean {
  return [...staffRolesByEmail(environment).values()].some(
    (roles) => roles.size > 1
  );
}

/**
 * One address, one list. An address on two is refused, because nobody may guess
 * which role was meant; everybody else signs in as usual
 * (OWNER-ANSWERS-2026-12-28).
 */
export function roleForCalendarPilotEmail(
  email: string | undefined,
  environment: NodeJS.ProcessEnv = process.env
): CalendarPilotStaffRole | undefined {
  if (email === undefined) return undefined;
  const roles = staffRolesByEmail(environment).get(email.trim().toLowerCase());
  if (roles !== undefined && roles.size > 1)
    throw new AuthenticationRequiredError();
  return roles?.values().next().value;
}

export function tokenHasTotpSecondFactor(token: DecodedIdToken): boolean {
  const firebase: unknown = token.firebase;
  return (
    typeof firebase === 'object' &&
    firebase !== null &&
    !Array.isArray(firebase) &&
    'sign_in_second_factor' in firebase &&
    firebase['sign_in_second_factor'] === 'totp'
  );
}

export function isCalendarPilotSessionActive(
  session: CalendarPilotSessionRecord,
  actorId: string,
  role: CalendarPilotStaffRole,
  now: string,
  accountDisabled = false
): boolean {
  if (
    session.actorId !== actorId ||
    session.actorRole !== role ||
    session.revokedAt !== null
  ) {
    return false;
  }
  try {
    assertUtcTimestamp(session.expiresAt, 'staffSession.expiresAt');
    if (Date.parse(now) >= Date.parse(session.expiresAt)) return false;
    return evaluateStaffSession({
      now,
      issuedAt: session.createdAt,
      lastSeenAt: session.lastSeenAt,
      accountDisabled
    }).active;
  } catch {
    // Invalid stored timestamps deny authentication, not a public 400/500.
    return false;
  }
}

function proofLifetime(token: DecodedIdToken, now: string) {
  try {
    assertUtcTimestamp(now, 'staffSession.now');
  } catch {
    throw new AuthenticationRequiredError();
  }
  if (!Number.isSafeInteger(token.auth_time) || token.auth_time < 0) {
    throw new AuthenticationRequiredError();
  }
  const issuedMs = token.auth_time * 1000;
  const nowMs = Date.parse(now);
  const remainingMs = issuedMs + STAFF_ABSOLUTE_SESSION_MS - nowMs;
  if (issuedMs > nowMs || remainingMs <= 0)
    throw new AuthenticationRequiredError();
  return {
    expiresAt: new Date(issuedMs + STAFF_ABSOLUTE_SESSION_MS).toISOString(),
    remainingMs
  };
}

function isAccountDisabled(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'auth/user-disabled'
  );
}

function sdkDenial(error: unknown): never {
  if (isAccountDisabled(error)) throw new DisabledAccountError();
  throw new AuthenticationRequiredError();
}

/** The SDK codes that say the presented session itself is not acceptable. */
const SESSION_REFUSAL_CODES: ReadonlySet<unknown> = new Set([
  'auth/session-cookie-expired',
  'auth/session-cookie-revoked',
  'auth/invalid-session-cookie',
  'auth/id-token-expired',
  'auth/id-token-revoked',
  'auth/invalid-id-token',
  'auth/argument-error',
  'auth/user-not-found',
  'auth/user-disabled'
]);

/**
 * firebase-admin reports a failed public-key download as `auth/argument-error`
 * and only its fixed opening words tell it apart. Matched at the start only: a
 * refusal message can quote text from the cookie further on.
 */
const KEY_DOWNLOAD_FAILURE =
  /^(?:Error fetching public keys|Error while making request: )/;

/**
 * For `authenticate`: throws 503 unless the SDK error is a refusal of the
 * session. It only picks the status; the caller must still refuse afterwards.
 */
function assertSessionRefusal(error: unknown): void {
  const { code, message } = (error ?? {}) as {
    readonly code?: unknown;
    readonly message?: unknown;
  };
  if (
    !SESSION_REFUSAL_CODES.has(code) ||
    (code === 'auth/argument-error' &&
      typeof message === 'string' &&
      KEY_DOWNLOAD_FAILURE.test(message))
  )
    throw new ServiceUnavailableError();
}

/** Firestore reports an update to a missing document as gRPC NOT_FOUND. */
const SESSION_RECORD_GONE = 5;
const ACCOUNT_GONE = 'auth/user-not-found';

/** A target that no longer exists is already revoked; anything else rethrows. */
function alreadyGone(code: string | number): (error: unknown) => void {
  return (error) => {
    if (
      typeof error !== 'object' ||
      error === null ||
      !('code' in error) ||
      error.code !== code
    )
      throw error;
  };
}

/**
 * Google ID tokens are exchanged for an HttpOnly session cookie only after
 * verified email, allowlist membership and a TOTP second factor are proven.
 * The cookie value and CSRF token are stored only as hashes in Firestore.
 */
export class CalendarPilotSessionService {
  public constructor(
    private readonly auth: Auth,
    private readonly db: Firestore,
    private readonly environment: NodeJS.ProcessEnv = process.env,
    private readonly telemetry: CalendarPilotSessionGateTelemetry = NOOP_CALENDAR_PILOT_SESSION_GATE_TELEMETRY,
    /**
     * CP-03 usage ingress (ADR-0008). When on and the maintenance allowlist is
     * valid, the session, staff_login event and — for the first runtime login
     * — the trial-start marker commit in one transaction. When off, it writes
     * only the session; when classification is unavailable, it writes the
     * session and monthly gap marker in one transaction.
     */
    private readonly recordBusinessDeliveryUsage = false
  ) {
    // Fails startup on an unknown mode. In `server` mode the Google login is
    // the only login factor; the code is checked per sensitive operation.
    this.stepUpMode = readStepUpMode(environment);
    this.loginNeedsFirebaseSecondFactor = this.stepUpMode === 'firebase';
  }

  /** `STAFF_STEP_UP_MODE`; read once so every check in a process agrees. */
  public readonly stepUpMode: StepUpMode;
  private readonly loginNeedsFirebaseSecondFactor: boolean;

  private emitGate(event: CalendarPilotSessionGateEvent): void {
    try {
      this.telemetry.emit(event);
    } catch {
      // Telemetry must never change authentication control flow.
    }
  }

  public async create(
    idToken: string,
    now = new Date().toISOString(),
    beforeIssue?: (actorId: string) => Promise<void>,
    previousCookieValue?: string
  ): Promise<CreatedCalendarPilotSession> {
    const correlationId = randomUUID();
    const decoded = await this.auth
      .verifyIdToken(idToken, true)
      .catch(async (error: unknown) => {
        this.emitGate({
          correlationId,
          operation: CALENDAR_SESSION_GATE_OPERATION.verifyToken,
          result: 'denied',
          errorCode: classifyCalendarSessionVerifyTokenError(error)
        });
        if (isAccountDisabled(error))
          await this.endSessionsOfDisabledAccount(
            () => this.auth.verifyIdToken(idToken, false),
            now
          );
        throw new AuthenticationRequiredError();
      });
    if (decoded.email_verified !== true) {
      this.emitGate({
        correlationId,
        operation: CALENDAR_SESSION_GATE_OPERATION.emailVerified,
        result: 'denied',
        errorCode: CALENDAR_SESSION_GATE_ERROR.emailVerified
      });
      throw new AuthenticationRequiredError();
    }
    const role = roleForCalendarPilotEmail(decoded.email, this.environment);
    if (role === undefined) {
      this.emitGate({
        correlationId,
        operation: CALENDAR_SESSION_GATE_OPERATION.allowlist,
        result: 'denied',
        errorCode: CALENDAR_SESSION_GATE_ERROR.allowlist
      });
      throw new AuthenticationRequiredError();
    }
    if (
      this.loginNeedsFirebaseSecondFactor &&
      !tokenHasTotpSecondFactor(decoded)
    ) {
      this.emitGate({
        correlationId,
        operation: CALENDAR_SESSION_GATE_OPERATION.secondFactor,
        result: 'denied',
        errorCode: secondFactorDenialErrorCode(
          classifyCalendarSessionSecondFactor(decoded)
        )
      });
      throw new AuthenticationRequiredError();
    }
    const user = await this.auth.getUser(decoded.uid).catch(sdkDenial);
    if (user.disabled)
      this.emitGate({
        correlationId,
        operation: CALENDAR_SESSION_GATE_OPERATION.accountEnabled,
        result: 'denied',
        errorCode: CALENDAR_SESSION_GATE_ERROR.accountDisabled
      });
    if (user.disabled)
      await this.endSessionsOfDisabledAccount(() => decoded, now);
    if (user.disabled) throw new DisabledAccountError();

    if (decoded.firebase?.sign_in_provider !== 'google.com') {
      throw new AuthenticationRequiredError();
    }
    const lifetime = proofLifetime(decoded, now);
    // firebase-admin's installed minimum is five minutes, not a new idle policy.
    if (lifetime.remainingMs < 5 * 60 * 1000)
      throw new AuthenticationRequiredError();
    await beforeIssue?.(decoded.uid);
    let cookieValue: string;
    try {
      cookieValue = await this.auth.createSessionCookie(idToken, {
        expiresIn: lifetime.remainingMs
      });
    } catch (error) {
      this.emitGate({
        correlationId,
        operation: CALENDAR_SESSION_GATE_OPERATION.cookieCreate,
        result: 'error',
        errorCode: CALENDAR_SESSION_GATE_ERROR.cookieCreate
      });
      throw error;
    }
    // Recheck after external cookie issuance, before store/usage writes or
    // returning credentials. This is not atomic across Firebase/Firestore.
    const currentUser = await this.auth.getUser(decoded.uid).catch(() => {
      throw new AuthenticationRequiredError();
    });
    if (currentUser.disabled) {
      this.emitGate({
        correlationId,
        operation: CALENDAR_SESSION_GATE_OPERATION.accountEnabled,
        result: 'denied',
        errorCode: CALENDAR_SESSION_GATE_ERROR.accountDisabled
      });
      await this.endSessionsOfDisabledAccount(() => decoded, now);
      throw new AuthenticationRequiredError();
    }
    if (roleForCalendarPilotEmail(decoded.email, this.environment) !== role) {
      this.emitGate({
        correlationId,
        operation: CALENDAR_SESSION_GATE_OPERATION.allowlist,
        result: 'denied',
        errorCode: CALENDAR_SESSION_GATE_ERROR.allowlist
      });
      throw new AuthenticationRequiredError();
    }
    const sessionId = digest(cookieValue);
    const sessionRef = this.db
      .collection(STEP_UP_COLLECTIONS.sessions)
      .doc(sessionId);
    const csrfToken = randomBytes(32).toString('base64url');
    const expiresAt = lifetime.expiresAt;
    const event = this.recordBusinessDeliveryUsage
      ? staffLoginUsageEvent({
          uid: decoded.uid,
          email: decoded.email,
          role,
          occurredAt: now,
          environment: this.environment
        })
      : undefined;
    const record: CalendarPilotSessionRecord = {
      actorId: decoded.uid,
      actorRole: role,
      csrfHash: digest(csrfToken),
      createdAt: now,
      lastSeenAt: now,
      expiresAt,
      revokedAt: null,
      // Decided here once; a later allowlist change does not rewrite it.
      ...(event === undefined ? {} : { usageClass: event.eventClass })
    };
    try {
      if (this.recordBusinessDeliveryUsage) {
        if (event !== undefined) {
          const firstUseRef = this.db
            .collection(BUSINESS_DELIVERY_COLLECTIONS.milestones)
            .doc(FIRST_ELIGIBLE_USE_DOC);
          await this.db.runTransaction(async (transaction) => {
            const firstUse = await transaction.get(firstUseRef);
            transaction.create(sessionRef, record);
            transaction.create(
              this.db
                .collection(BUSINESS_DELIVERY_COLLECTIONS.usageEvents)
                .doc(event.eventId),
              event
            );
            if (!firstUse.exists && event.eventClass === 'runtime')
              transaction.create(firstUseRef, {
                schemaVersion: 1,
                occurredAt: now,
                eventId: event.eventId
              });
          });
        } else {
          const month = taipeiCalendarDateOf(now).slice(0, 7);
          const captureGapRef = this.db
            .collection(BUSINESS_DELIVERY_COLLECTIONS.milestones)
            .doc(staffUsageCaptureGapDocumentId(month));
          await this.db.runTransaction(async (transaction) => {
            const captureGap = await transaction.get(captureGapRef);
            transaction.create(sessionRef, record);
            if (!captureGap.exists) {
              transaction.create(captureGapRef, {
                schemaVersion: 1,
                month,
                firstObservedAt: now,
                reason: 'maintenance_allowlist_unready'
              });
            }
          });
        }
      } else {
        await sessionRef.create(record);
      }
    } catch (error) {
      this.emitGate({
        correlationId,
        operation: CALENDAR_SESSION_GATE_OPERATION.firestoreCreate,
        result: 'error',
        errorCode: CALENDAR_SESSION_GATE_ERROR.firestoreCreate
      });
      throw error;
    }
    // Read once more, now that the session is stored: whoever stops the account
    // from here on finds it among the ones to end.
    const stored = await this.auth.getUser(decoded.uid).catch(() => undefined);
    if (stored?.disabled !== false) {
      if (stored === undefined)
        await sessionRef
          .update({ revokedAt: now })
          .catch(() => this.emitEndFailed());
      else await this.endSessionsOfDisabledAccount(() => decoded, now);
      this.emitGate({
        correlationId,
        operation: CALENDAR_SESSION_GATE_OPERATION.accountEnabled,
        ...(stored === undefined
          ? {
              result: 'error',
              errorCode: CALENDAR_SESSION_GATE_ERROR.accountUnread
            }
          : {
              result: 'denied',
              errorCode: CALENDAR_SESSION_GATE_ERROR.accountDisabled
            })
      });
      throw new AuthenticationRequiredError();
    }
    if (previousCookieValue !== undefined)
      await this.supersedePreviousSession(
        previousCookieValue,
        decoded.uid,
        sessionId,
        now
      );
    this.emitGate({
      correlationId,
      operation: CALENDAR_SESSION_GATE_OPERATION.create,
      result: 'ok',
      errorCode: null
    });
    return {
      cookieName: CALENDAR_PILOT_COOKIE,
      cookieValue,
      cookieMaxAgeSeconds: Math.floor(lifetime.remainingMs / 1000),
      csrfToken,
      authentication: { actorId: decoded.uid, actorRole: role }
    };
  }

  /**
   * R5: a new tab has no sessionStorage CSRF token, so the front end signs in
   * again and the browser's single __session cookie is overwritten. Mark the
   * same actor's previous session revoked so it is not orphaned. Firestore
   * only: revoking Firebase refresh tokens would kill the session just issued.
   * Best effort; a failure here must never fail the login.
   */
  public async supersedePreviousSession(
    previousCookieValue: string,
    actorId: string,
    newSessionId: string,
    now = new Date().toISOString()
  ): Promise<void> {
    try {
      const previous = await this.auth.verifySessionCookie(
        previousCookieValue,
        false
      );
      const previousId = digest(previousCookieValue);
      if (previous.uid !== actorId || previousId === newSessionId) return;
      await this.db
        .collection(STEP_UP_COLLECTIONS.sessions)
        .doc(previousId)
        .update({ revokedAt: now });
    } catch {
      // Expired, invalid or already-missing previous session: nothing to revoke.
    }
  }

  public async authenticate(
    cookieValue: string,
    now = new Date().toISOString()
  ): Promise<StaffAuthenticationContext & { readonly sessionId: string }> {
    if (cookieValue.trim() === '') throw new AuthenticationRequiredError();
    const decoded = await this.auth
      .verifySessionCookie(cookieValue, true)
      .catch(async (error: unknown) => {
        if (isAccountDisabled(error))
          await this.endSessionsOfDisabledAccount(
            () => this.auth.verifySessionCookie(cookieValue, false),
            now
          );
        // The SDK's decoder raises these, without a code, for an unreadable cookie.
        if (!(
          error instanceof SyntaxError ||
          error instanceof TypeError ||
          error instanceof RangeError
        ))
          assertSessionRefusal(error);
        throw new AuthenticationRequiredError();
      });
    proofLifetime(decoded, now);
    const role = roleForCalendarPilotEmail(decoded.email, this.environment);
    if (
      decoded.email_verified !== true ||
      role === undefined ||
      (this.loginNeedsFirebaseSecondFactor &&
        !tokenHasTotpSecondFactor(decoded)) ||
      decoded.firebase?.sign_in_provider !== 'google.com'
    )
      throw new AuthenticationRequiredError();
    const user = await this.auth
      .getUser(decoded.uid)
      .catch((error: unknown) => {
        assertSessionRefusal(error);
        return sdkDenial(error);
      });
    if (user.disabled) {
      await this.endSessionsOfDisabledAccount(() => decoded, now);
      throw new DisabledAccountError();
    }

    const sessionId = digest(cookieValue);
    const ref = this.db.collection(STEP_UP_COLLECTIONS.sessions).doc(sessionId);
    const usageClass = await this.db.runTransaction(async (transaction) => {
      const document = await transaction.get(ref);
      if (!document.exists) throw new AuthenticationRequiredError();
      const session = storedSessionRecord(document.data(), decoded.uid, role);
      if (
        !isCalendarPilotSessionActive(
          session,
          decoded.uid,
          role,
          now,
          user.disabled
        )
      )
        throw new AuthenticationRequiredError();
      // Approximate operational metadata, never an idle authorization gate.
      // This existing transaction serializes competing refreshes.
      const lastSeenAt = Date.parse(session.lastSeenAt);
      if (
        !Number.isFinite(lastSeenAt) ||
        Date.parse(now) - lastSeenAt >= 60_000
      ) {
        transaction.update(ref, { lastSeenAt: now });
      }
      return session.usageClass;
    });
    return {
      actorId: decoded.uid,
      actorRole: role,
      sessionId,
      ...(usageClass === undefined ? {} : { usageClass })
    };
  }

  /**
   * Stopping an account ends every one of its sessions for good, so enabling
   * it again later does not bring them back. Firebase only refuses while the
   * account is stopped; the first request it refuses, a sign-in included, marks
   * them all here. `proof` is the token that was presented, verified without the
   * check that refused it: it says whose account this is, never what else the
   * browser holds. The request is refused whatever happens to this write: when
   * it fails, one line without the account says so and the next request tries
   * again.
   */
  private async endSessionsOfDisabledAccount(
    proof: () => DecodedIdToken | Promise<DecodedIdToken>,
    now: string
  ): Promise<void> {
    try {
      const { uid } = await proof();
      const open = this.db
        .collection(STEP_UP_COLLECTIONS.sessions)
        .where('actorId', '==', uid)
        .where('revokedAt', '==', null);
      await this.db.runTransaction(async (transaction) => {
        for (const session of (await transaction.get(open)).docs)
          transaction.update(session.ref, { revokedAt: now });
      });
    } catch {
      this.emitEndFailed();
    }
  }

  /** A sign-in that could not be ended is still refused; this line says so. */
  private emitEndFailed(): void {
    this.emitGate({
      correlationId: randomUUID(),
      operation: CALENDAR_SESSION_GATE_OPERATION.endAll,
      result: 'error',
      errorCode: CALENDAR_SESSION_GATE_ERROR.endAll
    });
  }

  public async assertCsrf(sessionId: string, csrfToken: string): Promise<void> {
    const document = await this.db
      .collection(STEP_UP_COLLECTIONS.sessions)
      .doc(sessionId)
      .get();
    if (!document.exists || csrfToken.trim() === '')
      throw new AuthenticationRequiredError();
    const data = storedSessionData(document.data());
    const expected = Buffer.from(storedCsrfHash(data['csrfHash']), 'hex');
    const actual = Buffer.from(digest(csrfToken), 'hex');
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual))
      throw new AuthenticationRequiredError();
  }

  public async revoke(
    cookieValue: string,
    now = new Date().toISOString()
  ): Promise<void> {
    const correlationId = randomUUID();
    const decoded = await this.auth
      .verifySessionCookie(cookieValue, false)
      .catch((error: unknown) => {
        this.emitGate({
          correlationId,
          operation: CALENDAR_SESSION_GATE_OPERATION.revokeVerifyCookie,
          result: 'denied',
          errorCode: classifyCalendarSessionRevokeCookieError(error)
        });
        throw new AuthenticationRequiredError();
      });
    this.emitGate({
      correlationId,
      operation: CALENDAR_SESSION_GATE_OPERATION.revokeVerifyCookie,
      result: 'ok',
      errorCode: null
    });
    const sessionId = digest(cookieValue);
    const firestoreRevoke = this.db
      .collection(STEP_UP_COLLECTIONS.sessions)
      .doc(sessionId)
      .update({ revokedAt: now })
      .catch(alreadyGone(SESSION_RECORD_GONE))
      .then(() => {
        this.emitGate({
          correlationId,
          operation: CALENDAR_SESSION_GATE_OPERATION.revokeFirestore,
          result: 'ok',
          errorCode: null
        });
      })
      .catch((error: unknown) => {
        this.emitGate({
          correlationId,
          operation: CALENDAR_SESSION_GATE_OPERATION.revokeFirestore,
          result: 'error',
          errorCode: classifyCalendarSessionRevokeDependencyError(error)
        });
        throw error;
      });
    const firebaseRevoke = this.auth
      .revokeRefreshTokens(decoded.uid)
      .catch(alreadyGone(ACCOUNT_GONE))
      .then(() => {
        this.emitGate({
          correlationId,
          operation: CALENDAR_SESSION_GATE_OPERATION.revokeFirebaseTokens,
          result: 'ok',
          errorCode: null
        });
      })
      .catch((error: unknown) => {
        this.emitGate({
          correlationId,
          operation: CALENDAR_SESSION_GATE_OPERATION.revokeFirebaseTokens,
          result: 'error',
          errorCode: classifyCalendarSessionRevokeDependencyError(error)
        });
        throw error;
      });
    await Promise.all([firestoreRevoke, firebaseRevoke]);
  }
}
