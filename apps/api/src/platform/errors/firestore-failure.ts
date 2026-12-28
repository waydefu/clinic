import { GrpcStatus } from 'firebase-admin/firestore';

/**
 * The name of the gRPC status Firestore failed with, or undefined for any other
 * error. The SDK has already retried what it can retry, so an error that gets
 * here did not go away by itself. Only the status name is used: the message can
 * hold document paths.
 *
 * The maintenance gate and the rate limiter refuse with an error of their own
 * and keep the database's as its cause, so causes are followed.
 */
export function firestoreFailure(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  if (!('code' in error) || typeof error.code !== 'number')
    return firestoreFailure(error.cause);
  const status: string | undefined = GrpcStatus[error.code];
  return status === 'OK' ? undefined : status;
}
