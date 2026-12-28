import { opaqueLookupIdentities } from '@beauessence/domain/patient-lookup-identity.node';
import { phoneNumberForms } from '@beauessence/domain/phone-booking-guard.node';
import type {
  DocumentSnapshot,
  Firestore,
  Transaction
} from 'firebase-admin/firestore';
import { FieldValue } from 'firebase-admin/firestore';

import { PATIENT_COLLECTIONS } from '../patients/patient-directory.js';
import { CALENDAR_PILOT_COLLECTIONS } from './calendar-pilot/collections.js';

/** Everything on a Calendar review card that says who the patient is. */
const SUGGESTION = [
  'suggestedPatientId',
  'suggestedPatientName',
  'suggestionMethod'
] as const;
const PERSONAL_FIELDS = ['titlePrefill', ...SUGGESTION] as const;
const OPEN_CARD: ReadonlySet<unknown> = new Set([
  'pending',
  'unmatched',
  'conflict'
]);

const compact = (name: unknown): string | undefined =>
  typeof name === 'string' && name.trim() !== ''
    ? name.normalize('NFKC').replace(/\s+/gu, '').toLowerCase()
    : undefined;

/** Patients in use with this phone, however it is written, and birthday. */
async function activeRecordsOf(
  transaction: Transaction,
  db: Firestore,
  phoneDigits: string,
  birthMonthDay: string
): Promise<DocumentSnapshot[]> {
  const indexes = await Promise.all(
    opaqueLookupIdentities(phoneDigits, birthMonthDay).map((key) =>
      transaction.get(db.collection(PATIENT_COLLECTIONS.lookupIndex).doc(key))
    )
  );
  const ids = new Set(
    indexes.flatMap((index) => {
      const listed: unknown = index.data()?.['patientIds'];
      return Array.isArray(listed)
        ? listed.filter((id): id is string => typeof id === 'string')
        : [];
    })
  );
  if (ids.size === 0) return [];
  const patients = await transaction.getAll(
    ...[...ids].map((id) => db.collection(PATIENT_COLLECTIONS.patients).doc(id))
  );
  return patients.filter(
    (patient) =>
      patient.exists &&
      patient.data()?.['archivedAt'] == null &&
      patient.data()?.['retiredIntoPatientId'] === undefined
  );
}

/**
 * Whether a joined record's person is still a patient under the record it went
 * into, which may write the name in another way.
 */
async function survivorInUse(
  transaction: Transaction,
  db: Firestore,
  record: DocumentSnapshot,
  leaving: readonly DocumentSnapshot[]
): Promise<boolean> {
  const seen = new Set([record.id, ...leaving.map(({ id }) => id)]);
  let next: unknown = record.data()?.['retiredIntoPatientId'];
  while (typeof next === 'string' && next !== '' && !seen.has(next)) {
    seen.add(next);
    const survivor = await transaction.get(
      db.collection(PATIENT_COLLECTIONS.patients).doc(next)
    );
    if (!survivor.exists) return false;
    next = survivor.data()?.['retiredIntoPatientId'];
    if (next === undefined) return survivor.data()?.['archivedAt'] == null;
  }
  return false;
}

/**
 * Takes a person's details off the Calendar review cards when their records
 * are archived or deleted. The card itself stays, open or closed as it was:
 * staff still settle the event, and type the details themselves. Reads inside
 * the caller's transaction; run `apply` after its last read and count `size`
 * in its write limit.
 *
 * A card is about the person when its title has the phone, birthday and name of
 * one of the records. People may share a phone, even with the same birthday,
 * and the sync suggests a record without looking at the name: a card with
 * another name only loses the suggestion and keeps what its title says. So does
 * every card while the same person is still a patient under another record: the
 * title is about that record as well.
 */
export async function planReviewCardCleanupWithin(
  transaction: Transaction,
  db: Firestore,
  records: readonly DocumentSnapshot[],
  /** Closed cards keep only an id: it goes when the record itself does. */
  cards: 'open' | 'all'
): Promise<{ readonly size: number; readonly apply: () => void }> {
  const candidates = db.collection(CALENDAR_PILOT_COLLECTIONS.candidates);
  const found = new Map<
    string,
    { readonly card: DocumentSnapshot; readonly fields: readonly string[] }
  >();
  for (const record of records) {
    const name = compact(record.data()?.['name']);
    const isTheirs = (title: Record<string, unknown> | undefined) =>
      title === undefined ||
      name === undefined ||
      compact(title['name']) === name;
    const titleOf = (card: DocumentSnapshot) =>
      card.get('titlePrefill') as Record<string, unknown> | undefined;

    const phone: unknown = record.data()?.['phoneDigits'];
    const birthMonthDay: unknown = record.data()?.['birthMonthDay'];
    const readable = typeof phone === 'string' && /^\d{8,20}$/.test(phone);
    const stillAPatient =
      (await survivorInUse(transaction, db, record, records)) ||
      (readable &&
        typeof birthMonthDay === 'string' &&
        (await activeRecordsOf(transaction, db, phone, birthMonthDay)).some(
          (other) =>
            !records.some(({ id }) => id === other.id) &&
            (name === undefined || compact(other.data()?.['name']) === name)
        ));

    const suggested = await transaction.get(
      candidates.where('suggestedPatientId', '==', record.id)
    );
    for (const card of suggested.docs)
      if (!found.has(card.id))
        found.set(card.id, {
          card,
          fields:
            isTheirs(titleOf(card)) && !stillAPatient
              ? PERSONAL_FIELDS
              : SUGGESTION
        });

    if (!readable || stillAPatient) continue;
    const titled = await transaction.get(
      candidates.where('titlePrefill.phoneDigits', 'in', [
        ...phoneNumberForms(phone)
      ])
    );
    for (const card of titled.docs) {
      const title = titleOf(card);
      if (title?.['birthMonthDay'] === birthMonthDay && isTheirs(title))
        found.set(card.id, { card, fields: PERSONAL_FIELDS });
    }
  }
  const affected = [...found.values()].filter(
    ({ card }) =>
      cards === 'all' ||
      OPEN_CARD.has(card.get('status')) ||
      card.get('titlePrefill') !== undefined
  );
  return {
    size: affected.length,
    apply: () => {
      for (const { card, fields } of affected)
        transaction.update(
          card.ref,
          Object.fromEntries(
            fields.map((field) => [field, FieldValue.delete()])
          )
        );
    }
  };
}
