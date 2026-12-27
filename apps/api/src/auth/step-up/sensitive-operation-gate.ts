import { getAuth } from 'firebase-admin/auth';
import type { Firestore } from 'firebase-admin/firestore';

import { FreshReauthenticationVerifier } from '../../business-delivery/reauthentication.js';
import {
  defaultFirebaseApp,
  openFirestore
} from '../../platform/runtime/firebase-admin-app.js';
import { readStepUpMode, type StepUpMode } from './step-up-config.js';
import {
  readServerStepUp,
  type StepUpCheck,
  type StepUpEvidence
} from './step-up-records.js';

export interface SensitiveOperationInput {
  readonly idToken: string | undefined;
  readonly actorId: string;
  readonly sessionId?: string | undefined;
  readonly now: string;
  readonly maxAgeSeconds: number;
}

/** What a sensitive operation may keep about the check that let it through. */
export type StepUpReceipt = Pick<StepUpEvidence, 'stepUpId' | 'factorVersion'>;

/**
 * The shape the services depend on. `assertServerStepUp` is for the
 * operations that never asked for a re-login (delete appointment, legal hold,
 * export download); in `firebase` mode it passes with no receipt.
 */
export interface SensitiveOperationCheck {
  assertFresh(
    input: SensitiveOperationInput
  ): Promise<StepUpReceipt | undefined | void>;
  assertServerStepUp(
    input: Omit<SensitiveOperationInput, 'idToken' | 'maxAgeSeconds'>
  ): Promise<StepUpReceipt | undefined>;
}

/** Fields a business record keeps about the check; nothing in `firebase` mode. */
export function stepUpRecordFields(receipt: StepUpReceipt | undefined | void): {
  stepUpId?: string;
  factorVersion?: number;
} {
  return receipt === undefined
    ? {}
    : { stepUpId: receipt.stepUpId, factorVersion: receipt.factorVersion };
}

/**
 * The one check every sensitive operation goes through. A request is judged by
 * exactly one mode: `firebase` accepts only a fresh re-login token (and, for
 * the operations that never asked before, nothing); `server` accepts only the
 * session's own step-up record and ignores any re-login token.
 */
export class SensitiveOperationGate implements SensitiveOperationCheck {
  public constructor(
    private readonly mode: StepUpMode,
    private readonly reauthentication: Pick<
      FreshReauthenticationVerifier,
      'assertFresh'
    >,
    private readonly db: Pick<Firestore, 'collection'>
  ) {}

  private async check(
    input: SensitiveOperationInput,
    firebase: StepUpCheck
  ): Promise<StepUpReceipt | undefined> {
    if (this.mode === 'firebase') {
      if (firebase === 'reauth')
        await this.reauthentication.assertFresh({
          idToken: input.idToken,
          actorId: input.actorId,
          now: input.now,
          maxAgeSeconds: input.maxAgeSeconds
        });
      return undefined;
    }
    const evidence = await readServerStepUp(
      this.db as Firestore,
      input.actorId,
      input.sessionId,
      Date.parse(input.now)
    );
    return {
      stepUpId: evidence.stepUpId,
      factorVersion: evidence.factorVersion
    };
  }

  /** The seven operations that already asked for a fresh re-login. */
  public assertFresh(
    input: SensitiveOperationInput
  ): Promise<StepUpReceipt | undefined> {
    return this.check(input, 'reauth');
  }

  /** Delete appointment, legal hold, export download. */
  public assertServerStepUp(
    input: Omit<SensitiveOperationInput, 'idToken' | 'maxAgeSeconds'>
  ): Promise<StepUpReceipt | undefined> {
    return this.check(
      { ...input, idToken: undefined, maxAgeSeconds: 0 },
      'none'
    );
  }
}

/** No receipt (`firebase` mode) or a real one; anything else is a defect. */
function receiptOf(value: unknown): StepUpReceipt | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as StepUpReceipt).stepUpId === 'string' &&
    typeof (value as StepUpReceipt).factorVersion === 'number'
  )
    return value as StepUpReceipt;
  throw new Error('The sensitive-operation check returned an unknown result.');
}

type SessionBound = { readonly actorId: string; readonly sessionId?: string };

/** Runs the shared check for one of the seven operations that asked for a re-login. */
export async function assertSensitive(
  check: SensitiveOperationCheck,
  input: Omit<SensitiveOperationInput, 'actorId' | 'sessionId'>,
  actor: SessionBound
): Promise<StepUpReceipt | undefined> {
  return receiptOf(
    await check.assertFresh({
      ...input,
      actorId: actor.actorId,
      ...(actor.sessionId === undefined ? {} : { sessionId: actor.sessionId })
    })
  );
}

/** Runs the shared check for an operation that never asked for a re-login. */
export async function assertSensitiveServerOnly(
  check: SensitiveOperationCheck,
  input: { readonly now: string },
  actor: SessionBound
): Promise<StepUpReceipt | undefined> {
  return receiptOf(
    await check.assertServerStepUp({
      now: input.now,
      actorId: actor.actorId,
      ...(actor.sessionId === undefined ? {} : { sessionId: actor.sessionId })
    })
  );
}

/** The process-wide gate: mode from the environment, real verifier and store. */
export function createSensitiveOperationGate(
  environment: NodeJS.ProcessEnv = process.env
): SensitiveOperationGate {
  const app = defaultFirebaseApp();
  return new SensitiveOperationGate(
    readStepUpMode(environment),
    new FreshReauthenticationVerifier(getAuth(app)),
    openFirestore()
  );
}
