import type { Firestore, Transaction } from 'firebase-admin/firestore';
import { z } from 'zod';
import { UtcIsoTimestampSchema } from '@beauessence/contracts';
import { STEP_UP_VALIDITY_SECONDS } from '@beauessence/domain/step-up.node';

import {
  AuthenticationRequiredError,
  StepUpError
} from '../../platform/errors/api-error.js';

/** Server-only collections; Firestore Rules deny every client path to them. */
export const STEP_UP_COLLECTIONS = {
  factors: 'staff_step_up_factors',
  pending: 'staff_step_up_pending',
  permits: 'staff_step_up_permits',
  attempts: 'staff_step_up_attempts',
  audit: 'staff_step_up_audit',
  sessions: 'calendar_pilot_sessions'
} as const;

const Iso = UtcIsoTimestampSchema;
const Version = z.number().int().min(1);

export const FactorRecordSchema = z.object({
  status: z.enum(['active', 'disabled']),
  factorVersion: Version,
  secretCipher: z.string().min(1).max(4000),
  lastCounter: z.number().int().min(0).nullable()
});
export type FactorRecord = z.infer<typeof FactorRecordSchema>;

export const PendingRecordSchema = z.object({
  sessionId: z.string().min(1),
  factorVersion: Version,
  secretCipher: z.string().min(1).max(4000),
  expiresAt: Iso
});
export type PendingRecord = z.infer<typeof PendingRecordSchema>;

export const PermitRecordSchema = z.object({
  permitHash: z.string().regex(/^[a-f0-9]{64}$/),
  expiresAt: Iso,
  usedAt: Iso.nullable()
});
export type PermitRecord = z.infer<typeof PermitRecordSchema>;

export const AttemptRecordSchema = z.object({
  consecutiveFailures: z.number().int().min(0),
  lockCycle: z.number().int().min(0),
  lockedUntilMs: z.number().int().nullable(),
  lastFailureAtMs: z.number().int().nullable()
});

/** Who a session belongs to and whether it was ended. */
export const SessionIdentitySchema = z.object({
  actorId: z.string().min(1),
  revokedAt: z.string().nullable()
});

/** The step-up part of a session document; every field is absent until used. */
export const SessionStepUpSchema = SessionIdentitySchema.extend({
  stepUpVerifiedAt: Iso.nullish(),
  stepUpExpiresAt: Iso.nullish(),
  stepUpId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{16,64}$/)
    .nullish(),
  factorVersion: Version.nullish(),
  stepUpCounter: z.number().int().min(0).nullish(),
  stepUpFailures: z.number().int().min(0).nullish(),
  /** When the last miss counted in `stepUpFailures` happened. */
  stepUpLastFailureAtMs: z.number().int().min(0).nullish()
});
export type SessionStepUp = z.infer<typeof SessionStepUpSchema>;

/** A malformed record is as good as no record: never a pass. */
export function parseRecord<T>(
  schema: z.ZodType<T>,
  value: unknown
): T | undefined {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export interface StepUpEvidence {
  readonly stepUpId: string;
  readonly factorVersion: number;
  readonly counter: number;
  readonly expiresAt: string;
}

/** The session's current verification, or undefined when none is valid. */
export function currentStepUp(
  session: SessionStepUp,
  nowMs: number
): StepUpEvidence | undefined {
  const { stepUpVerifiedAt, stepUpExpiresAt, stepUpId, factorVersion } =
    session;
  if (
    session.revokedAt !== null ||
    stepUpVerifiedAt == null ||
    stepUpExpiresAt == null ||
    stepUpId == null ||
    factorVersion == null ||
    session.stepUpCounter == null
  )
    return undefined;
  const verified = Date.parse(stepUpVerifiedAt);
  const expires = Date.parse(stepUpExpiresAt);
  if (
    !Number.isFinite(nowMs) ||
    !Number.isFinite(verified) ||
    expires - verified !== STEP_UP_VALIDITY_SECONDS * 1000 ||
    verified > nowMs ||
    nowMs >= expires
  )
    return undefined;
  return {
    stepUpId,
    factorVersion,
    counter: session.stepUpCounter,
    expiresAt: stepUpExpiresAt
  };
}

export type StepUpCheck = 'reauth' | 'none';

/**
 * Reads the session and factor and returns the live verification for this
 * session. Used by the one shared sensitive-operation check, before and again
 * inside the operation's transaction; it throws the fixed step-up errors and
 * never says why a record was refused.
 */
export async function readServerStepUp(
  db: Firestore,
  actorId: string,
  sessionId: string | undefined,
  nowMs: number,
  transaction?: Transaction
): Promise<StepUpEvidence> {
  if (sessionId === undefined || sessionId === '')
    throw new StepUpError('STEP_UP_REQUIRED');
  const refs = [
    db.collection(STEP_UP_COLLECTIONS.sessions).doc(sessionId),
    db.collection(STEP_UP_COLLECTIONS.factors).doc(actorId)
  ] as const;
  const [sessionSnap, factorSnap] = await (transaction ?? db).getAll(...refs);
  const identity = sessionSnap?.exists
    ? parseRecord(SessionIdentitySchema, sessionSnap.data())
    : undefined;
  if (
    identity === undefined ||
    identity.actorId !== actorId ||
    identity.revokedAt !== null
  )
    throw new AuthenticationRequiredError();
  // A damaged verification field is a session that has not entered a code.
  const session = parseRecord(SessionStepUpSchema, sessionSnap?.data());
  if (!factorSnap?.exists) throw new StepUpError('STEP_UP_NOT_ENROLLED');
  const factor = parseRecord(FactorRecordSchema, factorSnap.data());
  if (factor === undefined) throw new StepUpError('STEP_UP_REQUIRED');
  if (factor.status !== 'active') throw new StepUpError('STEP_UP_NOT_ENROLLED');
  const evidence =
    session === undefined ? undefined : currentStepUp(session, nowMs);
  if (evidence === undefined || evidence.factorVersion !== factor.factorVersion)
    throw new StepUpError('STEP_UP_REQUIRED');
  return evidence;
}
