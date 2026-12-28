import type {
  DocumentSnapshot,
  Firestore,
  Transaction
} from 'firebase-admin/firestore';

import { PATIENT_COLLECTIONS } from '../patients/patient-directory.js';

export interface JoinedPatientRecords {
  /** Records retired into the given one, through earlier merges too. */
  readonly retired: readonly DocumentSnapshot[];
  /** The given record and every other one of the same person. */
  readonly joined: readonly DocumentSnapshot[];
}

/**
 * Every record of one person: staff may have confirmed that several are the
 * same, and each retired one points at the record it went into. Read inside the
 * caller's transaction, so a change to any of them makes that transaction retry.
 */
export async function readJoinedPatientRecords(
  transaction: Transaction,
  db: Firestore,
  record: DocumentSnapshot
): Promise<JoinedPatientRecords> {
  const patients = db.collection(PATIENT_COLLECTIONS.patients);
  // Adds every record retired into these ids, through earlier merges too
  // (a Set visits what is added to it), and returns the ones it found.
  const collectRetired = async (
    ids: Set<string>
  ): Promise<DocumentSnapshot[]> => {
    const records: DocumentSnapshot[] = [];
    for (const id of ids) {
      const found = await transaction.get(
        patients.where('retiredIntoPatientId', '==', id)
      );
      for (const item of found.docs) {
        if (ids.has(item.id)) continue;
        ids.add(item.id);
        records.push(item);
      }
    }
    return records;
  };
  const retired = await collectRetired(new Set([record.id]));
  // Up to the last survivor, then down to everything retired into it.
  const ids = new Set([record.id, ...retired.map((item) => item.id)]);
  const known = ids.size;
  const joined = [record, ...retired];
  let survivorId = survivorOf(record);
  while (survivorId !== undefined && !ids.has(survivorId)) {
    ids.add(survivorId);
    const survivor = await transaction.get(patients.doc(survivorId));
    joined.push(survivor);
    survivorId = survivorOf(survivor);
  }
  if (ids.size > known) joined.push(...(await collectRetired(ids)));
  return { retired, joined };
}

function survivorOf(record: DocumentSnapshot): string | undefined {
  const id: unknown = record.data()?.['retiredIntoPatientId'];
  return typeof id === 'string' ? id : undefined;
}

/** Anything but an absent or false hold on any of them keeps them all. */
export function isAnyRecordHeld(records: readonly DocumentSnapshot[]): boolean {
  return records.some((record) => {
    const hold: unknown = record.data()?.['legalHold'];
    return hold !== undefined && hold !== false;
  });
}
