/**
 * Which Firestore database the API, the workers and the scripts open
 * (OWNER-ANSWERS-2026-12-27): after a restore, one setting points them all at
 * the restored database. Server-only, and without imports, so that a plain Node
 * script can load this file without a build.
 */

/** Firestore's own name for the database every process has always used. */
export const DEFAULT_FIRESTORE_DATABASE_ID = '(default)';

// https://firebase.google.com/docs/firestore/manage-databases, 2026-12-27
const DATABASE_ID = /^[a-z][a-z0-9-]{2,61}[a-z0-9]$/;
const UUID_LIKE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export const INVALID_FIRESTORE_DATABASE_ID =
  'FIRESTORE_DATABASE_ID is not a Firestore database id (4 to 63 lowercase letters, digits or hyphens). Leave it unset for (default).';

/**
 * Reads the value of FIRESTORE_DATABASE_ID. Unset or empty is the default
 * database. Anything else that is not a database id throws: falling back to the
 * default would write to the database that was just replaced.
 */
export function firestoreDatabaseId(configured: string | undefined): string {
  if (configured === undefined || configured === '')
    return DEFAULT_FIRESTORE_DATABASE_ID;
  if (
    configured === DEFAULT_FIRESTORE_DATABASE_ID ||
    (DATABASE_ID.test(configured) && !UUID_LIKE.test(configured))
  )
    return configured;
  throw new Error(INVALID_FIRESTORE_DATABASE_ID);
}
