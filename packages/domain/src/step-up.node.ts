import { createHmac, timingSafeEqual } from 'node:crypto';

import {
  AUTHORIZATION_LOCK_FAILURE_THRESHOLD,
  authorizationLockDurationMs
} from './staff-auth-parameters.js';

/**
 * Server-side TOTP (RFC 6238: HMAC-SHA-1, 30 s step, 6 digits) and the lock
 * rules for the staff step-up code (STAFF-STEP-UP-2026-12-17). Server-only:
 * it uses node:crypto and must stay out of the browser copy of this package.
 */

export const STEP_UP_TOTP_STEP_SECONDS = 30;
export const STEP_UP_CODE_DIGITS = 6;
/** Fixed lifetime of a verification; never extended. */
export const STEP_UP_VALIDITY_SECONDS = 600;
/** Failures after which a single session is revoked. */
export const STEP_UP_SESSION_FAILURE_LIMIT = 5;
/** A quiet period this long clears the account's failure history. */
export const STEP_UP_FAILURE_MEMORY_MS = 24 * 60 * 60 * 1000;
export const STEP_UP_SECRET_BYTES = 20;

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function stepUpCounterAt(nowMs: number): number {
  return Math.floor(nowMs / 1000 / STEP_UP_TOTP_STEP_SECONDS);
}

export function totpCode(secret: Uint8Array, counter: number): string {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  // RFC 6238 的驗證碼用 HMAC-SHA1：手機驗證器的預設，不一定支援其他演算法。HMAC
  // 不受 SHA-1 碰撞攻擊影響（攻擊者沒有密鑰）。掃描只對這一行放行這一條規則：負責人
  // 2026-12-18 同意，記在決策登記簿 STAFF-STEP-UP-2026-12-17。
  // nosemgrep: security.semgrep.clinic.javascript.weak-cryptography
  const digest = createHmac('sha1', secret).update(message).digest();
  const offset = (digest[digest.length - 1] as number) & 0x0f;
  const binary = digest.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 10 ** STEP_UP_CODE_DIGITS).padStart(
    STEP_UP_CODE_DIGITS,
    '0'
  );
}

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

export type TotpOutcome =
  | { readonly kind: 'match'; readonly counter: number }
  /** Right code, but not newer than the last accepted time step. */
  | { readonly kind: 'replayed'; readonly counter: number }
  | { readonly kind: 'invalid' };

/**
 * Accepts the previous, current and next time step, and only a step newer than
 * `lastCounter`. Every candidate is compared in constant time, and all three
 * are always computed so the number of matches is not observable. When several
 * match, the newest wins.
 */
export function checkTotp(input: {
  readonly secret: Uint8Array;
  readonly code: string;
  readonly nowMs: number;
  readonly lastCounter: number | null;
}): TotpOutcome {
  if (!/^[0-9]{6}$/.test(input.code)) return { kind: 'invalid' };
  const given = Buffer.from(input.code, 'utf8');
  const now = stepUpCounterAt(input.nowMs);
  let best: number | undefined;
  for (const counter of [now - 1, now, now + 1]) {
    const expected = Buffer.from(totpCode(input.secret, counter), 'utf8');
    if (
      timingSafeEqual(given, expected) &&
      (best === undefined || counter > best)
    )
      best = counter;
  }
  if (best === undefined) return { kind: 'invalid' };
  if (input.lastCounter !== null && best <= input.lastCounter)
    return { kind: 'replayed', counter: best };
  return { kind: 'match', counter: best };
}

export interface StepUpAttemptState {
  readonly consecutiveFailures: number;
  readonly lockCycle: number;
  readonly lockedUntilMs: number | null;
  readonly lastFailureAtMs: number | null;
}

export const EMPTY_STEP_UP_ATTEMPTS: StepUpAttemptState = {
  consecutiveFailures: 0,
  lockCycle: 0,
  lockedUntilMs: null,
  lastFailureAtMs: null
};

export function stepUpAttemptsAt(
  state: StepUpAttemptState,
  nowMs: number
): StepUpAttemptState {
  const stale =
    state.lastFailureAtMs !== null &&
    nowMs - state.lastFailureAtMs >= STEP_UP_FAILURE_MEMORY_MS;
  return stale ? EMPTY_STEP_UP_ATTEMPTS : state;
}

export function isStepUpLocked(
  state: StepUpAttemptState,
  nowMs: number
): boolean {
  return state.lockedUntilMs !== null && nowMs < state.lockedUntilMs;
}

/** Five misses lock for 15 minutes, doubling per cycle up to 4 hours. */
export function recordStepUpFailure(
  state: StepUpAttemptState,
  nowMs: number
): StepUpAttemptState {
  const current = stepUpAttemptsAt(state, nowMs);
  if (isStepUpLocked(current, nowMs)) return current;
  const consecutiveFailures = current.consecutiveFailures + 1;
  if (consecutiveFailures < AUTHORIZATION_LOCK_FAILURE_THRESHOLD)
    return {
      ...current,
      consecutiveFailures,
      lockedUntilMs: null,
      lastFailureAtMs: nowMs
    };
  const lockCycle = current.lockCycle + 1;
  return {
    consecutiveFailures: 0,
    lockCycle,
    lockedUntilMs: nowMs + authorizationLockDurationMs(lockCycle),
    lastFailureAtMs: nowMs
  };
}
