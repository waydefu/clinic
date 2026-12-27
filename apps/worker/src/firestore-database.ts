import { getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';

import { firestoreDatabaseId } from '@beauessence/domain/firestore-database.node';

/**
 * The only place a worker opens Firestore; scripts/check-architecture.mjs
 * refuses any other. It says which database that is, so that the API's line and
 * the worker's can be compared after a switch
 * (docs/runbooks/backup-and-restore.md §4.3.1).
 */
export function openFirestore(
  service: string,
  env: NodeJS.ProcessEnv = process.env
): Firestore {
  const databaseId = firestoreDatabaseId(env['FIRESTORE_DATABASE_ID']);
  const db = getFirestore(getApps()[0] ?? initializeApp(), databaseId);
  process.stdout.write(
    `${JSON.stringify({
      severity: 'INFO',
      service,
      event: 'firestore_database_opened',
      databaseId: db.databaseId
    })}\n`
  );
  return db;
}
