import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual
} from 'node:crypto';

import { HttpException, NotFoundException } from '@nestjs/common';
import type { Firestore, Transaction } from 'firebase-admin/firestore';
import {
  EMPTY_STEP_UP_ATTEMPTS,
  STEP_UP_FAILURE_MEMORY_MS,
  STEP_UP_SECRET_BYTES,
  STEP_UP_SESSION_FAILURE_LIMIT,
  STEP_UP_VALIDITY_SECONDS,
  base32Encode,
  checkTotp,
  isStepUpLocked,
  recordStepUpFailure,
  stepUpAttemptsAt,
  type StepUpAttemptState
} from '@beauessence/domain/step-up.node';
import type { StaffStepUpStatusResponse } from '@beauessence/contracts';
import { isRole } from '@beauessence/domain';

import { CANDIDATE_ROLE_PERMISSIONS } from '../../platform/authorization/rbac.js';
import type { StructuredLogger } from '../../platform/runtime/structured-logger.js';

import type { FreshReauthenticationVerifier } from '../../business-delivery/reauthentication.js';
import {
  AuthenticationRequiredError,
  AuthorizationDeniedError,
  ConflictError,
  PlatformError,
  ServiceUnavailableError,
  StepUpError
} from '../../platform/errors/api-error.js';
import type { StepUpMode } from './step-up-config.js';
import {
  StepUpKeyUnavailableError,
  type StepUpKeyBinding,
  type StepUpKeyPort
} from './step-up-keys.js';
import {
  AttemptRecordSchema,
  FactorRecordSchema,
  PendingRecordSchema,
  PermitRecordSchema,
  STEP_UP_COLLECTIONS as C,
  SessionStepUpSchema,
  currentStepUp,
  parseRecord,
  type FactorRecord
} from './step-up-records.js';

/** 員工手機驗證器裡那一列的名稱（網頁說明寫的也是這個）。 */
export const AUTHENTICATOR_ROW_NAME = '一森渼 操作確認';

/** How long a started (not yet confirmed) enrollment and a permit live. */
export const STEP_UP_ENROLLMENT_WINDOW_MS = 10 * 60 * 1000;

export interface StepUpActor {
  readonly actorId: string;
  readonly actorRole: string;
  readonly sessionId: string;
}

export interface StaffStepUpDependencies {
  readonly db: Firestore;
  readonly mode: StepUpMode;
  readonly enrollmentOpen: boolean;
  /** Absent when no key service is configured: only enrollment and verify answer 503. */
  readonly keys: StepUpKeyPort | undefined;
  readonly project: string;
  readonly reauthentication: Pick<FreshReauthenticationVerifier, 'assertFresh'>;
  readonly nowUtc: () => string;
  readonly logger: StructuredLogger;
}

function hashOf(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function equalHex(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Whoever holds a permission that asks for the code (manager, maintainer). */
function isEnrollingRole(role: string): boolean {
  return (
    isRole(role) &&
    CANDIDATE_ROLE_PERMISSIONS[role].includes('manage_business_termination')
  );
}

type VerifyOutcome =
  | { readonly kind: 'ok' }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'locked' }
  /** This miss ended the session. */
  | { readonly kind: 'revoked' }
  | { readonly kind: 'stale' };

/**
 * Staff step-up (STAFF-STEP-UP-2026-12-17): enrollment, code check, early end
 * and status. Time comes from `nowUtc`. The key service is called only before
 * a transaction opens; the transaction re-reads what the call depended on.
 * A failed check commits its counter and audit first and only then answers,
 * so the answer can never roll the counter back.
 */
export class StaffStepUpService {
  public constructor(private readonly deps: StaffStepUpDependencies) {}

  private binding(actorId: string, factorVersion: number): StepUpKeyBinding {
    return {
      project: this.deps.project,
      purpose: 'staff_step_up_totp',
      actorId,
      factorVersion
    };
  }

  private requireKeys(): StepUpKeyPort {
    if (this.deps.keys === undefined)
      throw this.unavailable('STEP_UP_KEY_NOT_CONFIGURED');
    return this.deps.keys;
  }

  private async guarded<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof PlatformError || error instanceof HttpException)
        throw error;
      // Key service or store trouble: nothing passes, nothing is counted.
      if (error instanceof StepUpKeyUnavailableError)
        throw this.unavailable('STEP_UP_KEY_UNAVAILABLE');
      // With its cause, as everywhere else the database fails: the request is
      // logged as a system failure, which the 5xx alert counts.
      throw this.unavailable('STEP_UP_STORE_ERROR', error);
    }
  }

  /**
   * The 503 to throw, logged with a fixed reason code only: never a code,
   * secret, ciphertext or key name.
   */
  private unavailable(
    errorCode: string,
    cause?: unknown
  ): ServiceUnavailableError {
    try {
      this.deps.logger.emit({
        timestamp: this.deps.nowUtc(),
        environment: 'internal_test',
        service: 'api',
        correlationId: randomUUID(),
        operation: 'staff_step_up',
        result: 'error',
        errorCode,
        durationMs: 0,
        retryState: 'none'
      });
    } catch {
      // Logging must never change the answer.
    }
    return new ServiceUnavailableError(undefined, { cause });
  }

  private audit(
    transaction: Transaction,
    actorId: string,
    event: string,
    now: string,
    factorVersion: number | null,
    extra: Record<string, string | number> = {}
  ): void {
    // Codes, times and versions only: never a code, secret, name or phone.
    transaction.set(this.deps.db.collection(C.audit).doc(), {
      actorId,
      event,
      at: now,
      factorVersion,
      ...extra
    });
  }

  private async readAttempts(
    reader: Pick<Transaction, 'get'> | undefined,
    actorId: string
  ): Promise<StepUpAttemptState> {
    const ref = this.deps.db.collection(C.attempts).doc(actorId);
    const snap = await (reader === undefined ? ref.get() : reader.get(ref));
    if (!snap.exists) return EMPTY_STEP_UP_ATTEMPTS;
    const parsed = parseRecord(AttemptRecordSchema, snap.data());
    // A corrupt counter must not erase a lock: refuse until it is repaired.
    if (parsed === undefined)
      throw this.unavailable('STEP_UP_RECORD_UNREADABLE');
    return parsed;
  }

  private writeAttempts(
    transaction: Transaction,
    actorId: string,
    state: StepUpAttemptState
  ): void {
    transaction.set(this.deps.db.collection(C.attempts).doc(actorId), state);
  }

  private async readFactor(
    reader: Pick<Transaction, 'get'> | undefined,
    actorId: string
  ): Promise<FactorRecord | undefined | 'corrupt'> {
    const ref = this.deps.db.collection(C.factors).doc(actorId);
    const snap = await (reader === undefined ? ref.get() : reader.get(ref));
    if (!snap.exists) return undefined;
    return parseRecord(FactorRecordSchema, snap.data()) ?? 'corrupt';
  }

  // ---- status ----------------------------------------------------------

  public async status(actor: StepUpActor): Promise<StaffStepUpStatusResponse> {
    return this.guarded(async () => {
      const [factor, sessionSnap] = await Promise.all([
        this.readFactor(undefined, actor.actorId),
        this.deps.db.collection(C.sessions).doc(actor.sessionId).get()
      ]);
      const enrolled = typeof factor === 'object' && factor.status === 'active';
      const session = sessionSnap.exists
        ? parseRecord(SessionStepUpSchema, sessionSnap.data())
        : undefined;
      const live =
        this.deps.mode === 'server' && enrolled && session !== undefined
          ? currentStepUp(session, Date.parse(this.deps.nowUtc()))
          : undefined;
      return {
        mode: this.deps.mode,
        enrolled,
        verifiedUntil:
          live !== undefined &&
          live.factorVersion ===
            (factor as Extract<FactorRecord, object>).factorVersion
            ? live.expiresAt
            : null
      };
    });
  }

  // ---- enrollment -------------------------------------------------------

  /** Closed by default, and closed looks like a missing route. */
  public assertEnrollmentOpen(): void {
    if (!this.deps.enrollmentOpen) throw new NotFoundException();
  }

  private async enrollmentGate(
    actor: StepUpActor,
    reauthenticationToken: string | undefined,
    now: string
  ): Promise<StepUpKeyPort> {
    this.assertEnrollmentOpen();
    if (!isEnrollingRole(actor.actorRole)) throw new AuthorizationDeniedError();
    if (this.deps.mode === 'firebase')
      await this.deps.reauthentication.assertFresh({
        idToken: reauthenticationToken,
        actorId: actor.actorId,
        now,
        maxAgeSeconds: STEP_UP_VALIDITY_SECONDS
      });
    return this.requireKeys();
  }

  private async validPermit(
    reader: Pick<Transaction, 'get'> | undefined,
    actorId: string,
    permit: string,
    nowMs: number
  ): Promise<boolean> {
    const ref = this.deps.db.collection(C.permits).doc(actorId);
    const snap = await (reader === undefined ? ref.get() : reader.get(ref));
    const record = snap.exists
      ? parseRecord(PermitRecordSchema, snap.data())
      : undefined;
    return (
      record !== undefined &&
      record.usedAt === null &&
      nowMs < Date.parse(record.expiresAt) &&
      equalHex(record.permitHash, hashOf(permit))
    );
  }

  public async enrollStart(
    actor: StepUpActor,
    permit: string,
    reauthenticationToken: string | undefined
  ): Promise<{ secret: string; otpauthUri: string; expiresAt: string }> {
    return this.guarded(async () => {
      const now = this.deps.nowUtc();
      const nowMs = Date.parse(now);
      const keys = await this.enrollmentGate(actor, reauthenticationToken, now);
      const factor = await this.readFactor(undefined, actor.actorId);
      if (factor === 'corrupt')
        throw this.unavailable('STEP_UP_RECORD_UNREADABLE');
      if (factor?.status === 'active') throw new ConflictError();
      if (!(await this.validPermit(undefined, actor.actorId, permit, nowMs)))
        throw new AuthorizationDeniedError();
      const factorVersion = factor?.factorVersion ?? 1;
      const secret = randomBytes(STEP_UP_SECRET_BYTES);
      const secretCipher = await keys.encrypt(
        secret,
        this.binding(actor.actorId, factorVersion)
      );
      const expiresAt = new Date(
        nowMs + STEP_UP_ENROLLMENT_WINDOW_MS
      ).toISOString();
      await this.deps.db.runTransaction(async (transaction) => {
        const current = await this.readFactor(transaction, actor.actorId);
        const permitOk = await this.validPermit(
          transaction,
          actor.actorId,
          permit,
          nowMs
        );
        if (
          current === 'corrupt' ||
          current?.status === 'active' ||
          (current?.factorVersion ?? 1) !== factorVersion ||
          !permitOk
        )
          throw new ConflictError();
        transaction.set(this.deps.db.collection(C.pending).doc(actor.actorId), {
          sessionId: actor.sessionId,
          factorVersion,
          secretCipher,
          expiresAt
        });
        this.audit(
          transaction,
          actor.actorId,
          'enroll_started',
          now,
          factorVersion
        );
      });
      const encoded = base32Encode(secret);
      return {
        secret: encoded,
        // 驗證器裡那一列叫「一森渼 操作確認」，和手動輸入的說明一致，也和登入用的「一森渼」
        // 那一列分開（切換期間兩列並存）；不放英文或內部編號。
        otpauthUri: `otpauth://totp/${encodeURIComponent(AUTHENTICATOR_ROW_NAME)}?secret=${encoded}&algorithm=SHA1&digits=6&period=30`,
        expiresAt
      };
    });
  }

  public async enrollConfirm(
    actor: StepUpActor,
    permit: string,
    code: string,
    reauthenticationToken: string | undefined
  ): Promise<void> {
    const outcome = await this.guarded(async () => {
      const now = this.deps.nowUtc();
      const nowMs = Date.parse(now);
      const keys = await this.enrollmentGate(actor, reauthenticationToken, now);
      const pendingSnap = await this.deps.db
        .collection(C.pending)
        .doc(actor.actorId)
        .get();
      const pending = pendingSnap.exists
        ? parseRecord(PendingRecordSchema, pendingSnap.data())
        : undefined;
      if (
        pending === undefined ||
        pending.sessionId !== actor.sessionId ||
        !(nowMs < Date.parse(pending.expiresAt))
      )
        throw new ConflictError();
      const attempts = stepUpAttemptsAt(
        await this.readAttempts(undefined, actor.actorId),
        nowMs
      );
      if (isStepUpLocked(attempts, nowMs))
        throw new StepUpError('STEP_UP_LOCKED');
      const secret = await keys.decrypt(
        pending.secretCipher,
        this.binding(actor.actorId, pending.factorVersion)
      );
      return this.deps.db.runTransaction(
        async (transaction): Promise<VerifyOutcome> => {
          const [factor, pendingNow, stored] = await Promise.all([
            this.readFactor(transaction, actor.actorId),
            transaction.get(
              this.deps.db.collection(C.pending).doc(actor.actorId)
            ),
            this.readAttempts(transaction, actor.actorId)
          ]);
          const permitOk = await this.validPermit(
            transaction,
            actor.actorId,
            permit,
            nowMs
          );
          const livePending = pendingNow.exists
            ? parseRecord(PendingRecordSchema, pendingNow.data())
            : undefined;
          const sessions = await transaction.get(
            this.deps.db
              .collection(C.sessions)
              .where('actorId', '==', actor.actorId)
              .where('revokedAt', '==', null)
          );
          // The session that asks must still be live when this commits.
          if (!sessions.docs.some((doc) => doc.id === actor.sessionId))
            throw new AuthenticationRequiredError();
          if (
            factor === 'corrupt' ||
            factor?.status === 'active' ||
            livePending === undefined ||
            livePending.secretCipher !== pending.secretCipher ||
            livePending.sessionId !== actor.sessionId ||
            !permitOk
          )
            return { kind: 'stale' };
          const state = stepUpAttemptsAt(stored, nowMs);
          if (isStepUpLocked(state, nowMs)) return { kind: 'locked' };
          const result = checkTotp({
            secret,
            code,
            nowMs,
            lastCounter: null
          });
          const version = pending.factorVersion;
          if (result.kind !== 'match') {
            const next = recordStepUpFailure(state, nowMs);
            this.writeAttempts(transaction, actor.actorId, next);
            this.audit(
              transaction,
              actor.actorId,
              'enroll_failed',
              now,
              version
            );
            if (isStepUpLocked(next, nowMs))
              this.audit(transaction, actor.actorId, 'locked', now, version);
            return { kind: isStepUpLocked(next, nowMs) ? 'locked' : 'invalid' };
          }
          const permitRef = this.deps.db
            .collection(C.permits)
            .doc(actor.actorId);
          transaction.update(permitRef, { usedAt: now });
          transaction.set(
            this.deps.db.collection(C.factors).doc(actor.actorId),
            {
              status: 'active',
              factorVersion: version,
              secretCipher: pending.secretCipher,
              // The code that proved the secret cannot be used to verify.
              lastCounter: result.counter,
              enrolledAt: now
            }
          );
          transaction.delete(
            this.deps.db.collection(C.pending).doc(actor.actorId)
          );
          this.writeAttempts(
            transaction,
            actor.actorId,
            EMPTY_STEP_UP_ATTEMPTS
          );
          for (const other of sessions.docs)
            if (other.id !== actor.sessionId)
              transaction.update(other.ref, { revokedAt: now });
          this.audit(transaction, actor.actorId, 'enrolled', now, version);
          return { kind: 'ok' };
        }
      );
    });
    if (outcome.kind === 'ok') return;
    if (outcome.kind === 'locked') throw new StepUpError('STEP_UP_LOCKED');
    if (outcome.kind === 'stale') throw new ConflictError();
    throw new StepUpError('STEP_UP_INVALID');
  }

  // ---- verify / end -----------------------------------------------------

  public async verify(
    actor: StepUpActor,
    code: string
  ): Promise<StaffStepUpStatusResponse> {
    // `firebase` mode asks nobody for a code here.
    if (this.deps.mode !== 'server') throw new ConflictError();
    const outcome = await this.guarded(async () => {
      const keys = this.requireKeys();
      const now = this.deps.nowUtc();
      const nowMs = Date.parse(now);
      const factor = await this.readFactor(undefined, actor.actorId);
      if (factor === 'corrupt')
        throw this.unavailable('STEP_UP_RECORD_UNREADABLE');
      if (factor === undefined || factor.status !== 'active')
        throw new StepUpError('STEP_UP_NOT_ENROLLED');
      if (
        isStepUpLocked(
          stepUpAttemptsAt(
            await this.readAttempts(undefined, actor.actorId),
            nowMs
          ),
          nowMs
        )
      )
        throw new StepUpError('STEP_UP_LOCKED');
      const secret = await keys.decrypt(
        factor.secretCipher,
        this.binding(actor.actorId, factor.factorVersion)
      );
      const stepUpId = randomBytes(18).toString('base64url');
      const sessionRef = this.deps.db
        .collection(C.sessions)
        .doc(actor.sessionId);
      return this.deps.db.runTransaction(
        async (transaction): Promise<VerifyOutcome> => {
          const [live, stored, sessionSnap] = await Promise.all([
            this.readFactor(transaction, actor.actorId),
            this.readAttempts(transaction, actor.actorId),
            transaction.get(sessionRef)
          ]);
          const session = sessionSnap.exists
            ? parseRecord(SessionStepUpSchema, sessionSnap.data())
            : undefined;
          if (
            session === undefined ||
            session.actorId !== actor.actorId ||
            session.revokedAt !== null
          )
            throw new AuthenticationRequiredError();
          if (
            live === 'corrupt' ||
            live === undefined ||
            live.status !== 'active' ||
            live.factorVersion !== factor.factorVersion ||
            live.secretCipher !== factor.secretCipher
          )
            return { kind: 'stale' };
          const state = stepUpAttemptsAt(stored, nowMs);
          if (isStepUpLocked(state, nowMs)) return { kind: 'locked' };
          const version = live.factorVersion;
          const result = checkTotp({
            secret,
            code,
            nowMs,
            lastCounter: live.lastCounter
          });
          if (result.kind === 'replayed') {
            // The same session sending the same code again gets the answer it
            // already has, with the same end time. Anyone else must wait.
            const current = currentStepUp(session, nowMs);
            if (
              current !== undefined &&
              current.factorVersion === version &&
              current.counter === result.counter
            )
              return { kind: 'ok' };
            return { kind: 'invalid' };
          }
          if (result.kind === 'invalid') {
            const next = recordStepUpFailure(state, nowMs);
            // Like the account count, the session count starts over after a
            // quiet day. A count stored without its time never does.
            const lastFailure = session.stepUpLastFailureAtMs ?? nowMs;
            const failures =
              nowMs - lastFailure >= STEP_UP_FAILURE_MEMORY_MS
                ? 1
                : (session.stepUpFailures ?? 0) + 1;
            const revoke = failures >= STEP_UP_SESSION_FAILURE_LIMIT;
            this.writeAttempts(transaction, actor.actorId, next);
            transaction.update(sessionRef, {
              stepUpFailures: failures,
              stepUpLastFailureAtMs: nowMs,
              ...(revoke ? { revokedAt: now } : {})
            });
            this.audit(
              transaction,
              actor.actorId,
              'verify_failed',
              now,
              version
            );
            if (isStepUpLocked(next, nowMs))
              this.audit(transaction, actor.actorId, 'locked', now, version);
            if (revoke)
              this.audit(
                transaction,
                actor.actorId,
                'session_revoked',
                now,
                version
              );
            if (isStepUpLocked(next, nowMs)) return { kind: 'locked' };
            return { kind: revoke ? 'revoked' : 'invalid' };
          }
          const expiresAt = new Date(
            nowMs + STEP_UP_VALIDITY_SECONDS * 1000
          ).toISOString();
          transaction.update(sessionRef, {
            stepUpVerifiedAt: now,
            stepUpExpiresAt: expiresAt,
            stepUpId,
            factorVersion: version,
            stepUpCounter: result.counter,
            stepUpFailures: 0
          });
          transaction.update(
            this.deps.db.collection(C.factors).doc(actor.actorId),
            { lastCounter: result.counter }
          );
          this.writeAttempts(
            transaction,
            actor.actorId,
            EMPTY_STEP_UP_ATTEMPTS
          );
          // Written in this same transaction: if the audit cannot be stored,
          // the verification is not stored either.
          this.audit(transaction, actor.actorId, 'verified', now, version, {
            stepUpId
          });
          return { kind: 'ok' };
        }
      );
    });
    if (outcome.kind === 'ok') return this.status(actor);
    if (outcome.kind === 'locked') throw new StepUpError('STEP_UP_LOCKED');
    if (outcome.kind === 'revoked') throw new AuthenticationRequiredError();
    if (outcome.kind === 'stale') throw new ConflictError();
    throw new StepUpError('STEP_UP_INVALID');
  }

  public async end(actor: StepUpActor): Promise<StaffStepUpStatusResponse> {
    if (this.deps.mode !== 'server') throw new ConflictError();
    await this.guarded(async () => {
      const now = this.deps.nowUtc();
      const sessionRef = this.deps.db
        .collection(C.sessions)
        .doc(actor.sessionId);
      await this.deps.db.runTransaction(async (transaction) => {
        const snap = await transaction.get(sessionRef);
        const session = snap.exists
          ? parseRecord(SessionStepUpSchema, snap.data())
          : undefined;
        if (
          session === undefined ||
          session.actorId !== actor.actorId ||
          session.revokedAt !== null
        )
          throw new AuthenticationRequiredError();
        transaction.update(sessionRef, {
          stepUpVerifiedAt: null,
          stepUpExpiresAt: null,
          stepUpId: null,
          stepUpCounter: null
        });
        this.audit(
          transaction,
          actor.actorId,
          'ended',
          now,
          session.factorVersion ?? null
        );
      });
    });
    return this.status(actor);
  }
}
