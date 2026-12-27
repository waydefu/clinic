import { getAuth, type Auth } from 'firebase-admin/auth';
import type { Firestore, Transaction } from 'firebase-admin/firestore';

import { FreshReauthenticationVerifier } from '../../business-delivery/reauthentication.js';
import {
  defaultFirebaseApp,
  openFirestore
} from '../../platform/runtime/firebase-admin-app.js';
import {
  AuthenticationRequiredError,
  AuthorizationDeniedError
} from '../../platform/errors/api-error.js';
import { readStepUpMode, type StepUpMode } from './step-up-config.js';
import { readServerStepUp, type StepUpCheck } from './step-up-records.js';

export interface SensitiveOperationInput {
  readonly idToken: string | undefined;
  readonly actorId: string;
  readonly sessionId?: string | undefined;
  readonly now: string;
  readonly maxAgeSeconds: number;
  /**
   * `denied`: a re-login token that is missing or not accepted answers 403, for
   * the pages that read a 401 as an ended session. Only `firebase` mode looks at
   * it; an ended session is still a 401 in `server` mode.
   */
  readonly reauthRefusal?: 'denied';
}

/**
 * What a sensitive operation may keep about the check that let it through.
 * `reauthenticated` is false only for the operations that ask for nothing in
 * `firebase` mode; the other two fields exist in `server` mode alone.
 */
export interface StepUpReceipt {
  readonly reauthenticated: boolean;
  readonly stepUpId?: string;
  readonly factorVersion?: number;
}

/**
 * A check that passed before the operation's transaction opened. The session
 * can still be ended, or the authenticator reset, before the write commits, so
 * every transaction that does the work calls `confirm` as its first read and
 * keeps only the receipt it gets there. A retried transaction confirms again.
 */
export interface PassedSensitiveCheck {
  readonly reauthenticated: boolean;
  confirm(transaction: Transaction): Promise<StepUpReceipt>;
}

/**
 * The shape the services depend on. `assertServerStepUp` is for the export
 * download, which never asked for a re-login; in `firebase` mode it asks for
 * nothing.
 */
export interface SensitiveOperationCheck {
  assertFresh(input: SensitiveOperationInput): Promise<PassedSensitiveCheck>;
  assertServerStepUp(
    input: Omit<
      SensitiveOperationInput,
      'idToken' | 'maxAgeSeconds' | 'reauthRefusal'
    >
  ): Promise<PassedSensitiveCheck>;
}

/** Fields a business record keeps about the check; nothing in `firebase` mode. */
export function stepUpRecordFields(receipt: StepUpReceipt | undefined): {
  stepUpId?: string;
  factorVersion?: number;
} {
  return receipt?.stepUpId === undefined || receipt.factorVersion === undefined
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
    private readonly db: Firestore
  ) {}

  private async check(
    input: SensitiveOperationInput,
    firebase: StepUpCheck
  ): Promise<PassedSensitiveCheck> {
    if (this.mode === 'firebase') {
      const reauthenticated = firebase === 'reauth';
      if (reauthenticated)
        await this.reauthentication
          .assertFresh({
            idToken: input.idToken,
            actorId: input.actorId,
            now: input.now,
            maxAgeSeconds: input.maxAgeSeconds
          })
          .catch((error: unknown) => {
            throw input.reauthRefusal === 'denied' &&
              error instanceof AuthenticationRequiredError
              ? new AuthorizationDeniedError()
              : error;
          });
      return {
        reauthenticated,
        confirm: () => Promise.resolve({ reauthenticated })
      };
    }
    // Both reads judge the ten minutes at the time of the request.
    const read = (transaction?: Transaction) =>
      readServerStepUp(
        this.db,
        input.actorId,
        input.sessionId,
        Date.parse(input.now),
        transaction
      );
    await read();
    return {
      reauthenticated: true,
      confirm: async (transaction) => {
        const { stepUpId, factorVersion } = await read(transaction);
        return { reauthenticated: true, stepUpId, factorVersion };
      }
    };
  }

  /** Every sensitive operation except the export download. */
  public assertFresh(
    input: SensitiveOperationInput
  ): Promise<PassedSensitiveCheck> {
    return this.check(input, 'reauth');
  }

  /** The export download. */
  public assertServerStepUp(
    input: Omit<
      SensitiveOperationInput,
      'idToken' | 'maxAgeSeconds' | 'reauthRefusal'
    >
  ): Promise<PassedSensitiveCheck> {
    return this.check(
      { ...input, idToken: undefined, maxAgeSeconds: 0 },
      'none'
    );
  }
}

/** Anything a transaction could not confirm is a defect, never a pass. */
function passedCheckOf(value: unknown): PassedSensitiveCheck {
  if (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as PassedSensitiveCheck).reauthenticated === 'boolean' &&
    typeof (value as PassedSensitiveCheck).confirm === 'function'
  )
    return value as PassedSensitiveCheck;
  throw new Error('The sensitive-operation check returned an unknown result.');
}

type SessionBound = { readonly actorId: string; readonly sessionId?: string };

/** Runs the shared check for an operation that asks for a re-login in `firebase` mode. */
export async function assertSensitive(
  check: SensitiveOperationCheck,
  input: Omit<SensitiveOperationInput, 'actorId' | 'sessionId'>,
  actor: SessionBound
): Promise<PassedSensitiveCheck> {
  return passedCheckOf(
    await check.assertFresh({
      ...input,
      actorId: actor.actorId,
      ...(actor.sessionId === undefined ? {} : { sessionId: actor.sessionId })
    })
  );
}

/** Runs the shared check for the operation that asks for nothing in `firebase` mode. */
export async function assertSensitiveServerOnly(
  check: SensitiveOperationCheck,
  input: { readonly now: string },
  actor: SessionBound
): Promise<PassedSensitiveCheck> {
  return passedCheckOf(
    await check.assertServerStepUp({
      now: input.now,
      actorId: actor.actorId,
      ...(actor.sessionId === undefined ? {} : { sessionId: actor.sessionId })
    })
  );
}

/** The process-wide gate: mode from the environment, real verifier and store. */
export function createSensitiveOperationGate(
  environment: NodeJS.ProcessEnv = process.env,
  auth: Pick<Auth, 'verifyIdToken'> = getAuth(defaultFirebaseApp())
): SensitiveOperationGate {
  return new SensitiveOperationGate(
    readStepUpMode(environment),
    new FreshReauthenticationVerifier(auth),
    openFirestore()
  );
}
