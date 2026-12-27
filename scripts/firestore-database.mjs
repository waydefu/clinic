import { getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

// Node runs this TypeScript file as it is, so no build is needed first.
import { firestoreDatabaseId } from '../packages/domain/src/firestore-database.node.ts';

/**
 * The only place a script opens the database the API and the workers use;
 * check-architecture.mjs refuses any other. A script reads FIRESTORE_DATABASE_ID
 * from its own shell, not from Cloud Run, so it says on stderr which database it
 * opened: after a switch, a forgotten setting would write to the old one.
 */
export function openFirestore(projectId, environment = process.env) {
  const databaseId = firestoreDatabaseId(environment['FIRESTORE_DATABASE_ID']);
  const db = getFirestore(
    getApps()[0] ?? initializeApp({ projectId }),
    databaseId
  );
  process.stderr.write(`Firestore database: ${db.databaseId}\n`);
  return db;
}
