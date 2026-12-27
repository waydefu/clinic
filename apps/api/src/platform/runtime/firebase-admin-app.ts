import { getApp, getApps, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';

import { firestoreDatabaseId } from '@beauessence/domain/firestore-database.node';

/** Lazy resolution avoids import-time races with named emulator apps. */
export function defaultFirebaseApp(): App {
  if (getApps().some((app) => app.name === '[DEFAULT]')) return getApp();
  return initializeApp();
}

/**
 * The only place the API opens Firestore; scripts/check-architecture.mjs
 * refuses any other, so FIRESTORE_DATABASE_ID moves the whole API at once.
 */
export function openFirestore(): Firestore {
  return getFirestore(
    defaultFirebaseApp(),
    firestoreDatabaseId(process.env['FIRESTORE_DATABASE_ID'])
  );
}

export function vitestWithoutFirestoreEmulator(): boolean {
  return (
    process.env['VITEST'] !== undefined &&
    process.env['FIRESTORE_EMULATOR_HOST'] === undefined
  );
}
